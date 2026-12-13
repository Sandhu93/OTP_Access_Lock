/* Host-side proof that a grant envelope produced by the Cloudflare Worker passes src/grant_verifier.c.
 *
 * The vectors (vectors.h) come from the Worker's own canonicalClaims/buildEnvelope/es256Signer, and
 * gen_vectors.mjs checks each signature with WebCrypto. Here the real grant_verifier.c runs against
 * them with the real cJSON 1.7.19 the firmware links. Only the PSA crypto calls are replaced:
 * the stub accepts a signature only if the bytes the firmware hashes are identical to the bytes the
 * Worker signed and the decoded signature is the 64-byte r||s Node produced. Together with Node's
 * own verification, that shows the lock would verify the same signature with the same key. */
#include <string.h>

#include "unity.h"

#include "cJSON.c" /* the exact cJSON the firmware uses (managed_components/espressif__cjson) */

#include "grant_verifier.h"
#include "lock_logic.h"
#include "psa/crypto.h"
#include "vectors.h"

/* ---- PSA stand-ins ----------------------------------------------------------------------- */

static char s_hashed[1024];
static size_t s_hashed_len;
static uint8_t s_imported_key[65];
static size_t s_imported_key_len;
static const grant_vector_t *s_expected;

psa_status_t psa_crypto_init(void) { return PSA_SUCCESS; }

psa_status_t psa_hash_compute(psa_algorithm_t alg, const uint8_t *input, size_t input_length,
                              uint8_t *hash, size_t hash_size, size_t *hash_length)
{
    if (alg != PSA_ALG_SHA_256 || hash_size < 32 || input_length >= sizeof(s_hashed)) {
        return PSA_ERROR_GENERIC_ERROR;
    }
    memcpy(s_hashed, input, input_length);
    s_hashed[input_length] = '\0';
    s_hashed_len = input_length;
    /* A fake digest that still depends on every input byte. */
    uint32_t state = 2166136261u;
    for (size_t i = 0; i < input_length; ++i) state = (state ^ input[i]) * 16777619u;
    for (size_t i = 0; i < 32; ++i) hash[i] = (uint8_t)(state >> ((i % 4) * 8)) ^ (uint8_t)i;
    *hash_length = 32;
    return PSA_SUCCESS;
}

void psa_set_key_type(psa_key_attributes_t *a, uint32_t t) { (void)a; (void)t; }
void psa_set_key_usage_flags(psa_key_attributes_t *a, uint32_t f) { (void)a; (void)f; }
void psa_set_key_algorithm(psa_key_attributes_t *a, psa_algorithm_t alg) { (void)a; (void)alg; }
void psa_set_key_lifetime(psa_key_attributes_t *a, uint32_t l) { (void)a; (void)l; }
void psa_reset_key_attributes(psa_key_attributes_t *a) { (void)a; }
psa_status_t psa_destroy_key(psa_key_id_t key) { (void)key; return PSA_SUCCESS; }

psa_status_t psa_import_key(const psa_key_attributes_t *a, const uint8_t *data, size_t len, psa_key_id_t *key)
{
    (void)a;
    if (len != sizeof(s_imported_key)) return PSA_ERROR_GENERIC_ERROR;
    memcpy(s_imported_key, data, len);
    s_imported_key_len = len;
    *key = 1;
    return PSA_SUCCESS;
}

psa_status_t psa_verify_hash(psa_key_id_t key, psa_algorithm_t alg, const uint8_t *hash, size_t hash_length,
                             const uint8_t *signature, size_t signature_length)
{
    (void)key;
    (void)hash;
    if (alg != PSA_ALG_ECDSA(PSA_ALG_SHA_256) || hash_length != 32 || s_expected == NULL) return PSA_ERROR_GENERIC_ERROR;
    if (s_imported_key_len != 65 || s_imported_key[0] != 0x04 ||
        memcmp(s_imported_key, VECTOR_PUBLIC_KEY, 65) != 0) return PSA_ERROR_GENERIC_ERROR;
    if (signature_length != 64 || memcmp(signature, s_expected->signature, 64) != 0) return PSA_ERROR_GENERIC_ERROR;
    if (s_hashed_len != strlen(s_expected->claims) || memcmp(s_hashed, s_expected->claims, s_hashed_len) != 0) {
        return PSA_ERROR_GENERIC_ERROR;
    }
    return PSA_SUCCESS;
}

/* ---- helpers ------------------------------------------------------------------------------ */

static lock_logic_context_t s_lock;

static void open_session(uint16_t conn, uint8_t role, const uint8_t id[8])
{
    uint8_t frame[2 + 1 + 8] = {LOCK_LOGIC_PROTOCOL_VERSION, LOCK_LOGIC_CMD_OPEN_SESSION, role};
    memcpy(&frame[3], id, 8);
    const lock_logic_result_t result = lock_logic_handle_message_from_at(&s_lock, conn, frame, sizeof(frame), 1000);
    TEST_ASSERT_EQUAL_INT(LOCK_LOGIC_RESPONSE_SESSION_OPENED, result.response);
}

void setUp(void)
{
    static const uint8_t id_a[8] = {0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77};
    static const uint8_t id_b[8] = {0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff};
    lock_logic_init(&s_lock);
    open_session(1, LOCK_LOGIC_ROLE_REQUESTER, id_a);
    open_session(2, LOCK_LOGIC_ROLE_APPROVER, id_b);
    s_expected = NULL;
    s_hashed_len = 0;
    s_imported_key_len = 0;
}

void tearDown(void) {}

static grant_verify_result_t verify_at(const grant_vector_t *v, int64_t now, grant_verify_details_t *details)
{
    s_expected = v;
    return grant_verifier_verify(&s_lock, (const uint8_t *)v->envelope, strlen(v->envelope), now, details);
}

static grant_verify_result_t verify_bytes(const grant_vector_t *signed_as, const char *payload, int64_t now,
                                          grant_verify_details_t *details)
{
    s_expected = signed_as;
    return grant_verifier_verify(&s_lock, (const uint8_t *)payload, strlen(payload), now, details);
}

/* ---- tests -------------------------------------------------------------------------------- */

static void test_worker_envelope_verifies_and_reports_ids(void)
{
    grant_verify_details_t details;
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_OK, verify_at(&VEC_BASIC, VEC_BASIC.issued_at + 5, &details));
    TEST_ASSERT_TRUE(details.authenticated);
    TEST_ASSERT_EQUAL_STRING(VEC_BASIC.grant_id, details.grant_id);
    TEST_ASSERT_EQUAL_STRING(VEC_BASIC.request_id, details.request_id);
}

static void test_cjson_reserialization_is_byte_identical_to_signed_claims(void)
{
    /* Independent of the signature stub: re-print the grant exactly as the verifier does. */
    const grant_vector_t *all[] = {&VEC_BASIC, &VEC_SPECIAL_NONCE, &VEC_LIFETIME_120, &VEC_UPPER_SESSIONS, &VEC_DAY_ONE};
    for (size_t i = 0; i < sizeof(all) / sizeof(all[0]); ++i) {
        cJSON *envelope = cJSON_Parse(all[i]->envelope);
        TEST_ASSERT_NOT_NULL(envelope);
        char *printed = cJSON_PrintUnformatted(cJSON_GetObjectItemCaseSensitive(envelope, "grant"));
        TEST_ASSERT_NOT_NULL(printed);
        TEST_ASSERT_EQUAL_STRING(all[i]->claims, printed);
        cJSON_free(printed);
        cJSON_Delete(envelope);
    }
}

static void test_nonce_with_dash_and_underscore_verifies(void)
{
    TEST_ASSERT_NOT_NULL(strchr(strstr(VEC_SPECIAL_NONCE.claims, "\"nonce\""), '-'));
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_OK, verify_at(&VEC_SPECIAL_NONCE, VEC_SPECIAL_NONCE.issued_at + 1, NULL));
}

static void test_signature_is_86_char_base64url_decoding_to_64_bytes(void)
{
    const char *sig = strstr(VEC_BASIC.envelope, "\"signature\":\"") + strlen("\"signature\":\"");
    const char *end = strchr(sig, '"');
    TEST_ASSERT_EQUAL_INT(86, (int)(end - sig));
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_OK, verify_at(&VEC_UPPER_SESSIONS, VEC_UPPER_SESSIONS.issued_at + 1, NULL));
}

static void test_issued_at_may_lead_the_lock_clock_by_30_seconds_but_not_31(void)
{
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_EXPIRED, verify_at(&VEC_SKEW_EDGE, VEC_SKEW_EDGE.issued_at - 31, NULL));
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_OK, verify_at(&VEC_SKEW_EDGE, VEC_SKEW_EDGE.issued_at - 30, NULL));
}

static void test_grant_expires_exactly_at_expires_at(void)
{
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_EXPIRED, verify_at(&VEC_LAST_SECOND, VEC_LAST_SECOND.expires_at, NULL));
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_EXPIRED, verify_at(&VEC_LAST_SECOND, VEC_LAST_SECOND.expires_at + 600, NULL));
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_OK, verify_at(&VEC_LAST_SECOND, VEC_LAST_SECOND.expires_at - 1, NULL));
}

static void test_lifetime_cap_is_120_seconds(void)
{
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_EXPIRED, verify_at(&VEC_LIFETIME_121, VEC_LIFETIME_121.issued_at + 1, NULL));
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_OK, verify_at(&VEC_LIFETIME_120, VEC_LIFETIME_120.issued_at + 1, NULL));
}

static void test_unsynchronized_clock_rejects_grant(void)
{
    /* time(NULL) is ~0 before SNTP; the gateway never gets here, but the verifier must also refuse. */
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_EXPIRED, verify_at(&VEC_DAY_ONE, 12, NULL));
}

static void test_replayed_nonce_is_rejected(void)
{
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_OK, verify_at(&VEC_DAY_ONE, VEC_DAY_ONE.issued_at + 1, NULL));
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_REPLAY, verify_at(&VEC_DAY_ONE, VEC_DAY_ONE.issued_at + 2, NULL));
}

static void test_presence_requires_both_active_ble_sessions(void)
{
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_PRESENCE, verify_at(&VEC_ONE_SESSION, VEC_ONE_SESSION.issued_at + 1, NULL));
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_PRESENCE, verify_at(&VEC_UNKNOWN_SESSION, VEC_UNKNOWN_SESSION.issued_at + 1, NULL));

    /* A phone that dropped its BLE link no longer counts as present. */
    lock_logic_disconnect(&s_lock, 2);
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_PRESENCE, verify_at(&VEC_TAMPER_BASE, VEC_TAMPER_BASE.issued_at + 1, NULL));
}

static void test_wrong_key_id_or_locker_is_wrong_device_and_unauthenticated(void)
{
    grant_verify_details_t details;
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_WRONG_DEVICE, verify_at(&VEC_OTHER_KEY_ID, VEC_OTHER_KEY_ID.issued_at + 1, &details));
    TEST_ASSERT_FALSE(details.authenticated);
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_WRONG_DEVICE, verify_at(&VEC_OTHER_LOCKER, VEC_OTHER_LOCKER.issued_at + 1, &details));
    TEST_ASSERT_FALSE(details.authenticated);
}

static void test_tampered_claim_or_signature_is_bad_signature(void)
{
    char tampered[1024];
    grant_verify_details_t details;

    strcpy(tampered, VEC_TAMPER_BASE.envelope);
    char *request_id = strstr(tampered, "\"request_id\":\"") + strlen("\"request_id\":\"");
    request_id[0] = request_id[0] == 'a' ? 'b' : 'a';
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_BAD_SIGNATURE,
                          verify_bytes(&VEC_TAMPER_BASE, tampered, VEC_TAMPER_BASE.issued_at + 1, &details));
    TEST_ASSERT_FALSE(details.authenticated);

    strcpy(tampered, VEC_TAMPER_BASE.envelope);
    char *signature = strstr(tampered, "\"signature\":\"") + strlen("\"signature\":\"");
    signature[10] = signature[10] == 'A' ? 'B' : 'A';
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_BAD_SIGNATURE,
                          verify_bytes(&VEC_TAMPER_BASE, tampered, VEC_TAMPER_BASE.issued_at + 1, &details));
}

static void test_garbage_payload_is_bad_payload(void)
{
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_BAD_PAYLOAD, verify_bytes(&VEC_BASIC, "not json", 1790000001, NULL));
    TEST_ASSERT_EQUAL_INT(GRANT_VERIFY_BAD_PAYLOAD, verify_bytes(&VEC_BASIC, "{\"grant\":{},\"algorithm\":\"ES256\"}", 1790000001, NULL));
}

int main(void)
{
    UNITY_BEGIN();
    RUN_TEST(test_worker_envelope_verifies_and_reports_ids);
    RUN_TEST(test_cjson_reserialization_is_byte_identical_to_signed_claims);
    RUN_TEST(test_nonce_with_dash_and_underscore_verifies);
    RUN_TEST(test_signature_is_86_char_base64url_decoding_to_64_bytes);
    RUN_TEST(test_issued_at_may_lead_the_lock_clock_by_30_seconds_but_not_31);
    RUN_TEST(test_grant_expires_exactly_at_expires_at);
    RUN_TEST(test_lifetime_cap_is_120_seconds);
    RUN_TEST(test_unsynchronized_clock_rejects_grant);
    RUN_TEST(test_replayed_nonce_is_rejected);
    RUN_TEST(test_presence_requires_both_active_ble_sessions);
    RUN_TEST(test_wrong_key_id_or_locker_is_wrong_device_and_unauthenticated);
    RUN_TEST(test_tampered_claim_or_signature_is_bad_signature);
    RUN_TEST(test_garbage_payload_is_bad_payload);
    return UNITY_END();
}
