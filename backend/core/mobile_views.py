from datetime import timedelta

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from rest_framework import status
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from .authentication import MobileBearerAuthentication
from .models import Device, EnrolledUser, Locker, LockerEnrollment, OtpChallenge, PresenceSession, UnlockRequest
from .otp import decrypt_otp
from .serializers import MobileDeviceRegistrationSerializer, MobileHeartbeatSerializer, MobileLockerPresenceSerializer, MobileOtpVerifySerializer, MobilePresenceSerializer, MobileUnlockRequestSerializer, UnlockRequestSerializer
from .providers import GrantDeliveryFailed, ProviderNotConfigured
from .services import (
    expire_otp_challenge_if_needed,
    expire_unlock_request_if_needed,
    maybe_issue_unlock_grant,
    verify_otp_challenge,
)
from .workflow import APPROVED_WAITING


GRANT_DELIVERY_FAILED_DETAIL = (
    "The signed unlock grant could not be delivered to the locker, so it remains locked. "
    "Check that the locker is online and try again."
)


def _grant_provider_error(exc):
    """Fail-closed response for signing or MQTT delivery failures; never implies an unlock."""
    if isinstance(exc, GrantDeliveryFailed):
        body = {"detail": GRANT_DELIVERY_FAILED_DETAIL, "error_code": "grant_delivery_failed"}
    else:
        body = {
            "detail": "Unlock authorization is temporarily unavailable because the grant provider is not configured. The locker remains locked; contact the administrator.",
            "error_code": "grant_provider_unavailable",
        }
    return Response(body, status=status.HTTP_503_SERVICE_UNAVAILABLE)


def _fresh_presence_user_ids(unlock_request, now=None):
    cutoff = (now or timezone.now()) - timedelta(seconds=30)
    participants = [unlock_request.requester_id, unlock_request.second_party_id]
    return set(PresenceSession.objects.filter(
        Q(request=unlock_request) | Q(request__isnull=True, locker_id=unlock_request.locker_id),
        locker_id=unlock_request.locker_id,
        ended_at__isnull=True,
        last_heartbeat_at__gte=cutoff,
        user_id__in=participants,
    ).values_list("user_id", flat=True))


class MobileIdentityMixin:
    authentication_classes = [MobileBearerAuthentication]
    permission_classes = [IsAuthenticated]

    def identity(self, require_device=True):
        claims = getattr(self.request, "oidc_claims", {})
        if claims.get("token_use") == "demo_mobile":
            identity_query = EnrolledUser.objects.filter(
                id=claims.get("mobile_identity_id"),
                tenant_id=claims.get("tenant_id"),
                tenant__status="active",
                status="active",
            )
        else:
            subject = str(claims.get("sub", ""))
            if not subject:
                return None
            identity_query = EnrolledUser.objects.filter(oidc_subject=subject, status="active")
        identity = identity_query.select_related("tenant").first()
        if not identity:
            return None
        if not require_device:
            return identity
        device_id = self.request.headers.get("X-Device-ID", "")
        try:
            device = Device.objects.filter(id=device_id, tenant=identity.tenant, user=identity, status="active").first()
        except (ValidationError, ValueError):
            device = None
        if not device:
            return None
        self.request.mobile_device = device
        return identity

    def denied(self):
        return Response({"detail": "active enrolled mobile identity and device are required"}, status=status.HTTP_403_FORBIDDEN)


class MobileDeviceRegistrationView(MobileIdentityMixin, APIView):
    @transaction.atomic
    def post(self, request):
        identity = self.identity(require_device=False)
        if not identity:
            return self.denied()
        identity = EnrolledUser.objects.select_for_update().filter(id=identity.id).select_related("tenant").first()
        if not identity:
            return self.denied()
        serializer = MobileDeviceRegistrationSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        values = serializer.validated_data
        fingerprint = values["public_key_fingerprint"]
        device = Device.objects.filter(user=identity, public_key_fingerprint=fingerprint).first()
        if device and device.status in {"rejected", "revoked"}:
            return Response({"detail": "This device enrollment was rejected or revoked; re-enrollment requires the approved second-party ceremony.", "error_code": "device_enrollment_closed"}, status=status.HTTP_403_FORBIDDEN)
        if not device and Device.objects.filter(user=identity).exists():
            return Response({"detail": "A different device is already enrolled or awaiting review; replacement enrollment requires the approved second-party ceremony.", "error_code": "device_reenrollment_requires_second_party"}, status=status.HTTP_409_CONFLICT)
        if not device:
            device = Device.objects.create(
                tenant=identity.tenant,
                user=identity,
                platform=values["platform"],
                public_key_fingerprint=fingerprint,
                status="active" if settings.DEV_MODE else "pending",
            )
            from .services import _audit

            event_type = "mobile_device.enrollment_requested" if device.status == "pending" else "mobile_device.auto_enrolled_demo"
            _audit(identity.tenant, None, event_type, None, {"device_id": str(device.id), "user_id": str(identity.id), "platform": device.platform})
        device.platform = values["platform"]
        device.push_token = values.get("push_token", "")
        device.last_seen_at = timezone.now()
        device.save(update_fields=["platform", "push_token", "last_seen_at", "status"])
        response_status = status.HTTP_200_OK if device.status == "active" else status.HTTP_202_ACCEPTED
        return Response({"device_id": str(device.id), "status": device.status}, status=response_status)


class MobileDeviceEnrollmentStatusView(MobileIdentityMixin, APIView):
    def get(self, request, device_id):
        identity = self.identity(require_device=False)
        if not identity:
            return self.denied()
        device = Device.objects.filter(id=device_id, tenant=identity.tenant, user=identity).first()
        if not device:
            return Response({"detail": "device enrollment not found"}, status=status.HTTP_404_NOT_FOUND)
        return Response({"device_id": str(device.id), "status": device.status, "reviewed_at": device.reviewed_at})


def _enrollment(identity, locker):
    return LockerEnrollment.objects.filter(locker=locker, user=identity, revoked_at__isnull=True).exists()


def _eligible_second_parties(identity, locker):
    return EnrolledUser.objects.filter(
        tenant=identity.tenant,
        status="active",
        locker_enrollments__locker=locker,
        locker_enrollments__revoked_at__isnull=True,
        devices__status="active",
    ).exclude(id=identity.id).distinct().order_by("display_name", "employee_id")


class MobileEligibleSecondPartiesView(MobileIdentityMixin, APIView):
    def get(self, request):
        identity = self.identity()
        if not identity:
            return self.denied()
        try:
            locker_id = request.query_params.get("locker_id")
            locker = Locker.objects.get(id=locker_id, tenant=identity.tenant)
        except (Locker.DoesNotExist, ValidationError, ValueError, TypeError):
            return Response({"detail": "locker is not available to this identity"}, status=status.HTTP_404_NOT_FOUND)
        if not _enrollment(identity, locker):
            return Response({"detail": "locker enrollment is required"}, status=status.HTTP_403_FORBIDDEN)
        eligible = _eligible_second_parties(identity, locker)
        return Response([{
            "id": str(user.id),
            "display_name": user.display_name,
            "employee_id": user.employee_id,
        } for user in eligible])


class MobileUnlockRequestView(MobileIdentityMixin, APIView):
    def get(self, request):
        identity = self.identity()
        if not identity:
            return self.denied()
        now = timezone.now()
        # This endpoint feeds Person B's live-request picker. Keep it to valid,
        # assigned approvals; scanning and locking each of 20 historical rows
        # made this request scale linearly with history and led to concurrent
        # 15-60 second mobile polls against Neon.
        stale_ids = list(UnlockRequest.objects.filter(
            tenant=identity.tenant,
            second_party=identity,
            status__in=["pending_review", APPROVED_WAITING, "presence_verifying", "token_issued"],
        ).filter(Q(expires_at__lte=now) | Q(otp_challenge__expires_at__lte=now)).values_list("id", flat=True)[:20])
        for request_id in stale_ids:
            expire_unlock_request_if_needed(request_id)
            challenge = OtpChallenge.objects.filter(request_id=request_id, expires_at__lte=now).only("id").first()
            if challenge:
                expire_otp_challenge_if_needed(challenge.id)
        requests = UnlockRequest.objects.filter(
            tenant=identity.tenant,
            second_party=identity,
            status=APPROVED_WAITING,
            expires_at__gt=now,
            otp_challenge__expires_at__gt=now,
        ).select_related("locker", "locker__site", "requester", "second_party", "otp_challenge").order_by("-requested_at")[:20]
        return Response(UnlockRequestSerializer(requests, many=True).data)

    def post(self, request):
        identity = self.identity()
        if not identity:
            return self.denied()
        serializer = MobileUnlockRequestSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        values = serializer.validated_data
        locker = Locker.objects.filter(id=values["locker_id"], tenant=identity.tenant).first()
        if not locker or not _enrollment(identity, locker):
            return Response({"detail": "locker enrollment is required"}, status=status.HTTP_403_FORBIDDEN)
        eligible = _eligible_second_parties(identity, locker)
        second_party = None
        if values.get("second_party_id"):
            second_party = eligible.filter(id=values["second_party_id"]).first()
            if not second_party:
                return Response({"detail": "selected second party is not eligible for this locker", "error_code": "second_party_not_eligible"}, status=status.HTTP_400_BAD_REQUEST)
        else:
            eligible_parties = list(eligible[:2])
            if len(eligible_parties) == 1:
                # Safe default: an unambiguous eligible person needs no extra
                # selection step, including for clients that have not yet been
                # updated to send second_party_id.
                second_party = eligible_parties[0]
            elif len(eligible_parties) > 1:
                return Response({"detail": "choose an eligible second party before submitting this request", "error_code": "second_party_selection_required"}, status=status.HTTP_409_CONFLICT)
        if not second_party:
            return Response({"detail": "an eligible second party with an active enrolled device is required; ask an administrator to check locker enrollment and device approval", "error_code": "eligible_second_party_required"}, status=status.HTTP_409_CONFLICT)

        with transaction.atomic():
            unlock_request = UnlockRequest.objects.create(
                tenant=identity.tenant,
                locker=locker,
                requester=identity,
                second_party=second_party,
                reason=values["reason"],
                expires_at=timezone.now() + timedelta(minutes=10),
            )
            presence = PresenceSession.objects.create(
                request=unlock_request,
                user=identity,
                locker=locker,
                ble_session_id=values["ble_session_id"],
                authenticated_at=timezone.now(),
                last_heartbeat_at=timezone.now(),
            )
        response = UnlockRequestSerializer(unlock_request).data
        # The requester must keep this backend presence session fresh while the
        # administrator and second party complete the flow.  BLE heartbeats alone
        # are local to the lock and cannot satisfy the backend freshness check.
        response["presence_session_id"] = str(presence.id)
        return Response(response, status=status.HTTP_201_CREATED)


class MobileUnlockRequestDetailView(MobileIdentityMixin, APIView):
    def get(self, request, request_id):
        identity = self.identity()
        if not identity:
            return self.denied()
        unlock_request = UnlockRequest.objects.filter(id=request_id, tenant=identity.tenant, requester=identity).first()
        if not unlock_request:
            unlock_request = UnlockRequest.objects.filter(id=request_id, tenant=identity.tenant, second_party=identity).first()
        if not unlock_request:
            return Response({"detail": "request not found"}, status=status.HTTP_404_NOT_FOUND)
        unlock_request = expire_unlock_request_if_needed(unlock_request.id)
        response = UnlockRequestSerializer(unlock_request).data
        present_user_ids = _fresh_presence_user_ids(unlock_request)
        response["presence"] = {
            "requester_connected": unlock_request.requester_id in present_user_ids,
            "second_party_connected": unlock_request.second_party_id in present_user_ids,
        }
        return Response(response)


class MobilePresenceSessionView(MobileIdentityMixin, APIView):
    def post(self, request):
        identity = self.identity()
        if not identity:
            return self.denied()
        serializer = MobilePresenceSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        values = serializer.validated_data
        locker = Locker.objects.filter(id=values["locker_id"], tenant=identity.tenant).first()
        unlock_request = UnlockRequest.objects.filter(id=values["request_id"], tenant=identity.tenant).first()
        if unlock_request:
            unlock_request = expire_unlock_request_if_needed(unlock_request.id)
        if not locker or not unlock_request or unlock_request.locker_id != locker.id or not _enrollment(identity, locker):
            return Response({"detail": "presence session is not valid for this tenant/locker/request"}, status=status.HTTP_403_FORBIDDEN)
        if unlock_request.status != APPROVED_WAITING:
            return Response({"detail": "administrator approval is required before presence can be joined", "error_code": "request_not_approved"}, status=status.HTTP_409_CONFLICT)
        participant_ids = {unlock_request.requester_id, unlock_request.second_party_id}
        if identity.id not in participant_ids:
            return Response({"detail": "identity is not a participant in this request"}, status=status.HTTP_403_FORBIDDEN)
        now = timezone.now()
        presence = PresenceSession.objects.create(request=unlock_request, user=identity, locker=locker, ble_session_id=values["ble_session_id"], authenticated_at=now, last_heartbeat_at=now)
        try:
            maybe_issue_unlock_grant(unlock_request.id)
        except ProviderNotConfigured as exc:
            return _grant_provider_error(exc)
        return Response({"session_id": str(presence.id), "last_heartbeat_at": now}, status=status.HTTP_201_CREATED)


class MobileLockerPresenceSessionView(MobileIdentityMixin, APIView):
    def post(self, request):
        identity = self.identity()
        if not identity:
            return self.denied()
        serializer = MobileLockerPresenceSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        values = serializer.validated_data
        locker = Locker.objects.filter(id=values["locker_id"], tenant=identity.tenant).first()
        if not locker or not _enrollment(identity, locker):
            return Response({"detail": "locker enrollment is required for presence reporting"}, status=status.HTTP_403_FORBIDDEN)
        now = timezone.now()
        presence = PresenceSession.objects.create(
            request=None,
            user=identity,
            locker=locker,
            ble_session_id=values["ble_session_id"],
            authenticated_at=now,
            last_heartbeat_at=now,
        )
        return Response({"session_id": str(presence.id), "last_heartbeat_at": now}, status=status.HTTP_201_CREATED)


class MobilePresenceHeartbeatView(MobileIdentityMixin, APIView):
    def patch(self, request, session_id):
        identity = self.identity()
        if not identity:
            return self.denied()
        serializer = MobileHeartbeatSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        presence = PresenceSession.objects.filter(id=session_id, user=identity, ended_at__isnull=True).first()
        if not presence:
            return Response({"detail": "presence session not found"}, status=status.HTTP_404_NOT_FOUND)
        presence.last_heartbeat_at = timezone.now()
        if serializer.validated_data.get("ble_session_id"):
            presence.ble_session_id = serializer.validated_data["ble_session_id"]
            presence.save(update_fields=["last_heartbeat_at", "ble_session_id"])
        else:
            presence.save(update_fields=["last_heartbeat_at"])
        try:
            if presence.request_id:
                maybe_issue_unlock_grant(presence.request_id)
        except ProviderNotConfigured as exc:
            return _grant_provider_error(exc)
        return Response({"session_id": str(presence.id), "last_heartbeat_at": presence.last_heartbeat_at})


class MobilePresenceSessionDetailView(MobileIdentityMixin, APIView):
    def delete(self, request, session_id):
        identity = self.identity()
        if not identity:
            return self.denied()
        presence = PresenceSession.objects.filter(id=session_id, user=identity, ended_at__isnull=True).first()
        if not presence:
            return Response({"detail": "presence session not found"}, status=status.HTTP_404_NOT_FOUND)
        presence.ended_at = timezone.now()
        presence.save(update_fields=["ended_at"])
        return Response(status=status.HTTP_204_NO_CONTENT)


class MobileOtpChallengeView(MobileIdentityMixin, APIView):
    def get(self, request, challenge_id):
        identity = self.identity()
        if not identity:
            return self.denied()
        challenge = OtpChallenge.objects.filter(id=challenge_id, recipient=identity).select_related("request").first()
        if not challenge:
            return Response({"detail": "challenge not found"}, status=status.HTTP_404_NOT_FOUND)
        request_state = expire_unlock_request_if_needed(challenge.request_id)
        if request_state.status != APPROVED_WAITING:
            return Response({"detail": "administrator approval is required before this challenge can be used", "error_code": "request_not_approved"}, status=status.HTTP_409_CONFLICT)
        if expire_otp_challenge_if_needed(challenge.id):
            return Response({"detail": "OTP challenge has expired", "error_code": "challenge_expired"}, status=status.HTTP_410_GONE)
        present_user_ids = _fresh_presence_user_ids(request_state)
        if request_state.requester_id not in present_user_ids or identity.id not in present_user_ids:
            return Response({"detail": "both people must have a fresh locker-presence heartbeat before the OTP can be retrieved", "error_code": "presence_required"}, status=status.HTTP_409_CONFLICT)
        if challenge.delivery_status != "delivered":
            return Response({"detail": "challenge is not ready for retrieval"}, status=status.HTTP_409_CONFLICT)
        try:
            otp = decrypt_otp(challenge.otp_ciphertext)
        except ValueError:
            return Response({"detail": "challenge envelope is unavailable"}, status=status.HTTP_503_SERVICE_UNAVAILABLE)
        response = Response({
            "challenge_id": str(challenge.id),
            "request_id": str(challenge.request_id),
            "otp": otp,
            "expires_at": challenge.expires_at,
            "attempts_remaining": max(challenge.max_attempts - challenge.attempts, 0),
        })
        response["Cache-Control"] = "no-store"
        return response


class MobileOtpChallengeVerifyView(MobileIdentityMixin, APIView):
    def post(self, request, challenge_id):
        identity = self.identity()
        if not identity:
            return self.denied()
        challenge = OtpChallenge.objects.filter(id=challenge_id, recipient=identity).select_related("request").first()
        if not challenge:
            return Response({"detail": "challenge not found"}, status=status.HTTP_404_NOT_FOUND)
        request_state = expire_unlock_request_if_needed(challenge.request_id)
        if request_state.status != APPROVED_WAITING:
            return Response({"detail": "administrator approval is required before this challenge can be used", "error_code": "request_not_approved"}, status=status.HTTP_409_CONFLICT)
        present_user_ids = _fresh_presence_user_ids(request_state)
        if request_state.requester_id not in present_user_ids or identity.id not in present_user_ids:
            return Response({"detail": "both people must remain connected while verifying the OTP", "error_code": "presence_required"}, status=status.HTTP_409_CONFLICT)
        serializer = MobileOtpVerifySerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        try:
            verified = verify_otp_challenge(challenge.id, serializer.validated_data["otp"])
        except ProviderNotConfigured as exc:
            # The OTP verification rolls back with the failed grant, so the same code can be
            # retried while the challenge is still valid.
            return _grant_provider_error(exc)
        challenge.refresh_from_db()
        unlock_request = UnlockRequest.objects.get(id=challenge.request_id)
        body = {
            "verified": verified,
            "request": UnlockRequestSerializer(unlock_request).data,
            "attempts_remaining": max(challenge.max_attempts - challenge.attempts, 0),
        }
        if not verified:
            if unlock_request.status == "expired":
                body["error_code"] = "challenge_expired"
            elif unlock_request.status == "otp_locked_out":
                body["error_code"] = "otp_locked_out"
            else:
                body["error_code"] = "otp_invalid"
        return Response(body, status=status.HTTP_200_OK if verified else status.HTTP_400_BAD_REQUEST)
