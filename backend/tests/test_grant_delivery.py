"""Signed-grant delivery must be confirmed by the broker, and actuation by the lock.

The mobile app shows "unlocked" only after the request reaches ``actuated``. These tests pin
the two halves of that guarantee: a grant the broker did not accept never marks the request
``token_issued``, and only the lock's own result moves it on from there.
"""

import json
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from django.test import override_settings
from django.utils import timezone
from paho.mqtt.packettypes import PacketTypes
from paho.mqtt.reasoncodes import ReasonCode

from core import providers
from core.management.commands import mqtt_consumer
from core.models import EnrolledUser, Locker, PresenceSession, SignedUnlockGrant, Site, Tenant, UnlockRequest
from core.providers import GrantDeliveryFailed, MqttDeviceGateway, SignedGrant
from core.services import (
    GRANT_CONFIRMATION_GRACE,
    expire_unlock_request_if_needed,
    maybe_issue_unlock_grant,
    record_lock_grant_result,
)


MQTT_SETTINGS = dict(
    MQTT_BROKER_URL="mqtts://broker.example.test:8883",
    MQTT_USERNAME="test-emqx-user",
    MQTT_PASSWORD="test-emqx-password",
    MQTT_CA_CERT_PATH="",
    MQTT_CLIENT_CERT_PATH="",
    MQTT_CLIENT_KEY_PATH="",
    MQTT_CLIENT_ID="test-backend",
)


class FakeBrokerClient:
    """Stands in for paho's client; the loop thread is simulated synchronously."""

    def __init__(self, client_id, connack=0x00, puback=0x00, acknowledge_connect=True, acknowledge_publish=True):
        self.client_id = client_id
        self.connack = connack
        self.puback = puback
        self.acknowledge_connect = acknowledge_connect
        self.acknowledge_publish = acknowledge_publish
        self.on_connect = None
        self.on_publish = None
        self.published = []
        self.stopped = False

    def tls_set(self, **kwargs):
        pass

    def username_pw_set(self, username, password):
        pass

    def connect(self, host, port, keepalive):
        pass

    def loop_start(self):
        if self.acknowledge_connect:
            self.on_connect(self, None, None, ReasonCode(PacketTypes.CONNACK, identifier=self.connack), None)

    def publish(self, topic, payload, qos):
        self.published.append((topic, payload, qos))
        info = Mock()
        info.is_published.return_value = self.acknowledge_publish
        if self.acknowledge_publish:
            self.on_publish(self, None, 1, ReasonCode(PacketTypes.PUBACK, identifier=self.puback), None)
        return info

    def loop_stop(self):
        self.stopped = True

    def disconnect(self):
        pass


def publish_with(monkeypatch, **broker_behaviour):
    created = []

    def factory(*args, client_id, **kwargs):
        client = FakeBrokerClient(client_id, **broker_behaviour)
        created.append(client)
        return client

    monkeypatch.setattr(providers.mqtt, "Client", factory)
    with override_settings(**MQTT_SETTINGS):
        try:
            MqttDeviceGateway().publish_signed_grant("tenant-1", "locker-1", "grant-1", b"{}")
        finally:
            assert created and created[0].stopped
    return created[0]


def test_gateway_returns_when_broker_acknowledges_with_success(monkeypatch):
    client = publish_with(monkeypatch)

    assert client.published == [("locks/tenant-1/locker-1/commands", b"{}", 1)]
    # A unique client ID prevents taking over the long-running consumer's session.
    assert client.client_id.startswith("test-backend-grant-")
    assert client.client_id != "test-backend"


def test_gateway_fails_when_broker_never_acknowledges_publish(monkeypatch):
    with pytest.raises(GrantDeliveryFailed, match="did not acknowledge the signed grant"):
        publish_with(monkeypatch, acknowledge_publish=False)


def test_gateway_fails_when_lock_is_not_subscribed(monkeypatch):
    with pytest.raises(GrantDeliveryFailed, match="lock is not connected"):
        publish_with(monkeypatch, puback=0x10)


def test_gateway_fails_when_broker_denies_publish(monkeypatch):
    with pytest.raises(GrantDeliveryFailed, match="Not authorized"):
        publish_with(monkeypatch, puback=0x87)


def test_gateway_fails_when_broker_refuses_connection(monkeypatch):
    with pytest.raises(GrantDeliveryFailed, match="refused the connection"):
        publish_with(monkeypatch, connack=0x86)


def test_gateway_fails_when_broker_never_acknowledges_connection(monkeypatch):
    monkeypatch.setattr(providers, "MQTT_CONNACK_TIMEOUT_SECONDS", 0.01)
    with pytest.raises(GrantDeliveryFailed, match="did not acknowledge the connection"):
        publish_with(monkeypatch, acknowledge_connect=False)


def make_request(status="presence_verifying", hardware_id="delivery-lock"):
    tenant = Tenant.objects.create(name=f"Tenant {hardware_id}", slug=f"tenant-{hardware_id}")
    site = Site.objects.create(tenant=tenant, name="HQ")
    locker = Locker.objects.create(tenant=tenant, site=site, name="Vault", hardware_id=hardware_id)
    requester = EnrolledUser.objects.create(tenant=tenant, display_name="Person A", employee_id="DA", status="active")
    second_party = EnrolledUser.objects.create(tenant=tenant, display_name="Person B", employee_id="DB", status="active")
    request = UnlockRequest.objects.create(
        tenant=tenant,
        locker=locker,
        requester=requester,
        second_party=second_party,
        reason="delivery test",
        status=status,
        expires_at=timezone.now() + timedelta(minutes=5),
    )
    return request


def add_fresh_presence(request):
    now = timezone.now()
    for person, session_id in ((request.requester, "0011223344556677"), (request.second_party, "8899aabbccddeeff")):
        PresenceSession.objects.create(
            request=request, user=person, locker=request.locker, ble_session_id=session_id,
            authenticated_at=now, last_heartbeat_at=now,
        )


def make_issued_grant(request, expires_in=timedelta(seconds=45)):
    now = timezone.now()
    return SignedUnlockGrant.objects.create(
        request=request,
        locker=request.locker,
        key_id="test-key",
        nonce=f"nonce-{request.id}",
        issued_at=now,
        expires_at=now + expires_in,
        published_at=now,
    )


@pytest.mark.django_db
def test_undelivered_grant_leaves_request_unissued():
    request = make_request()
    add_fresh_presence(request)
    signer = Mock()
    signer.sign_unlock_grant.return_value = SignedGrant("test-key", b"signature")
    gateway = Mock()
    gateway.publish_signed_grant.side_effect = GrantDeliveryFailed("lock offline")

    with patch("core.services.get_signer", return_value=signer), patch("core.services.get_device_gateway", return_value=gateway):
        with pytest.raises(GrantDeliveryFailed):
            maybe_issue_unlock_grant(request.id)

    request.refresh_from_db()
    assert request.status == "presence_verifying"
    assert not SignedUnlockGrant.objects.filter(request=request).exists()


@pytest.mark.django_db
def test_lock_acceptance_marks_request_actuated():
    request = make_request(status="token_issued")
    grant = make_issued_grant(request)

    record_lock_grant_result(request.locker, grant.id, accepted=True, reason="signature_and_claims_valid")

    request.refresh_from_db()
    grant.refresh_from_db()
    assert request.status == "actuated"
    assert grant.actuated_at is not None


@pytest.mark.django_db
def test_lock_rejection_aborts_request():
    request = make_request(status="token_issued")
    grant = make_issued_grant(request)

    record_lock_grant_result(request.locker, grant.id, accepted=False, reason="presence")

    request.refresh_from_db()
    assert request.status == "aborted"


@pytest.mark.django_db
def test_replay_rejection_of_redelivered_grant_does_not_abort():
    request = make_request(status="token_issued")
    grant = make_issued_grant(request)

    record_lock_grant_result(request.locker, grant.id, accepted=False, reason="replay")

    request.refresh_from_db()
    assert request.status == "token_issued"


@pytest.mark.django_db
def test_lock_result_for_another_locker_is_ignored():
    request = make_request(status="token_issued")
    grant = make_issued_grant(request)
    other_request = make_request(status="pending_review", hardware_id="other-lock")

    assert record_lock_grant_result(other_request.locker, grant.id, accepted=True) is None

    request.refresh_from_db()
    assert request.status == "token_issued"


@pytest.mark.django_db
def test_unconfirmed_grant_expires_after_grace_period():
    request = make_request(status="token_issued")
    make_issued_grant(request, expires_in=-(GRANT_CONFIRMATION_GRACE + timedelta(seconds=1)))

    expire_unlock_request_if_needed(request.id)

    request.refresh_from_db()
    assert request.status == "expired"


@pytest.mark.django_db
def test_grant_still_awaiting_confirmation_is_not_expired():
    request = make_request(status="token_issued")
    make_issued_grant(request)

    expire_unlock_request_if_needed(request.id)

    request.refresh_from_db()
    assert request.status == "token_issued"


@pytest.mark.django_db
def test_consumer_maps_lock_acceptance_event_to_actuated_request():
    request = make_request(status="token_issued")
    grant = make_issued_grant(request)
    message = SimpleNamespace(
        topic=f"locks/{request.tenant_id}/{request.locker_id}/events",
        payload=json.dumps({
            "event_type": "unlock_grant_accepted",
            "reason": "signature_and_claims_valid",
            "grant_id": str(grant.id),
            "request_id": str(request.id),
        }).encode(),
    )

    mqtt_consumer.Command()._on_message(None, None, message)

    request.refresh_from_db()
    assert request.status == "actuated"


@pytest.mark.django_db
def test_consumer_ignores_grant_event_without_grant_id():
    request = make_request(status="token_issued")
    make_issued_grant(request)
    message = SimpleNamespace(
        topic=f"locks/{request.tenant_id}/{request.locker_id}/events",
        payload=json.dumps({"event_type": "unlock_grant_accepted", "reason": "signature_and_claims_valid"}).encode(),
    )

    mqtt_consumer.Command()._on_message(None, None, message)

    request.refresh_from_db()
    assert request.status == "token_issued"


@pytest.mark.django_db
def test_failed_delivery_rolls_back_otp_verification_so_code_can_be_retried():
    import secrets as std_secrets

    from core.models import OtpChallenge
    from core.otp import encrypt_otp, hash_otp
    from core.services import verify_otp_challenge

    request = make_request(status="approved_waiting_second_party")
    add_fresh_presence(request)
    salt = std_secrets.token_bytes(16)
    challenge = OtpChallenge.objects.create(
        request=request,
        recipient=request.second_party,
        otp_hash=hash_otp("123456", salt),
        otp_salt=salt.hex(),
        otp_ciphertext=encrypt_otp("123456"),
        delivery_status="delivered",
        expires_at=timezone.now() + timedelta(minutes=3),
    )
    signer = Mock()
    signer.sign_unlock_grant.return_value = SignedGrant("test-key", b"signature")
    gateway = Mock()
    gateway.publish_signed_grant.side_effect = GrantDeliveryFailed("lock offline")

    with patch("core.services.get_signer", return_value=signer), patch("core.services.get_device_gateway", return_value=gateway):
        with pytest.raises(GrantDeliveryFailed):
            verify_otp_challenge(challenge.id, "123456")

    challenge.refresh_from_db()
    request.refresh_from_db()
    assert challenge.verified_at is None
    assert challenge.attempts == 0
    assert request.status == "approved_waiting_second_party"
