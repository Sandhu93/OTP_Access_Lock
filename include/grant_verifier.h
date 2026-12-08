#ifndef GRANT_VERIFIER_H
#define GRANT_VERIFIER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "lock_logic.h"

typedef enum {
    GRANT_VERIFY_OK = 0,
    GRANT_VERIFY_BAD_PAYLOAD,
    GRANT_VERIFY_BAD_SIGNATURE,
    GRANT_VERIFY_WRONG_DEVICE,
    GRANT_VERIFY_EXPIRED,
    GRANT_VERIFY_REPLAY,
    GRANT_VERIFY_PRESENCE,
} grant_verify_result_t;

#define GRANT_VERIFIER_ID_MAX_LEN 64U

/*
 * Identifiers from a grant whose signature was verified. They are filled only after the
 * signature check passes, so a forged payload cannot make the lock report results for a
 * real grant. Rejections that occur before that point leave `authenticated` false.
 */
typedef struct {
    bool authenticated;
    char grant_id[GRANT_VERIFIER_ID_MAX_LEN];
    char request_id[GRANT_VERIFIER_ID_MAX_LEN];
} grant_verify_details_t;

/* `details` is optional; pass NULL when the identifiers are not needed. */
grant_verify_result_t grant_verifier_verify(const lock_logic_context_t *lock_context,
                                            const uint8_t *payload,
                                            size_t payload_len,
                                            int64_t now_epoch,
                                            grant_verify_details_t *details);
const char *grant_verify_result_name(grant_verify_result_t result);

#endif
