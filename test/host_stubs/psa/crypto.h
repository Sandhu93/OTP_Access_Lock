#ifndef HOST_STUB_PSA_CRYPTO_H
#define HOST_STUB_PSA_CRYPTO_H
/* Minimal PSA surface used by src/grant_verifier.c. The implementations live in
 * test_grant_verifier.c and compare against the bytes the Worker signed. */
#include <stddef.h>
#include <stdint.h>

typedef int32_t psa_status_t;
typedef uint32_t psa_algorithm_t;
typedef uint32_t psa_key_id_t;
typedef struct { uint32_t unused; } psa_key_attributes_t;

#define PSA_SUCCESS ((psa_status_t)0)
#define PSA_ERROR_GENERIC_ERROR ((psa_status_t)-132)
#define PSA_ALG_SHA_256 ((psa_algorithm_t)0x02000009)
#define PSA_ALG_ECDSA(hash) ((psa_algorithm_t)(0x06000600 | ((hash) & 0xff)))
#define PSA_KEY_ATTRIBUTES_INIT {0}
#define PSA_ECC_FAMILY_SECP_R1 0x12
#define PSA_KEY_TYPE_ECC_PUBLIC_KEY(family) ((uint32_t)(0x4000 | (family)))
#define PSA_KEY_USAGE_VERIFY_HASH 0x800U
#define PSA_KEY_LIFETIME_VOLATILE 0U

psa_status_t psa_crypto_init(void);
psa_status_t psa_hash_compute(psa_algorithm_t alg, const uint8_t *input, size_t input_length,
                              uint8_t *hash, size_t hash_size, size_t *hash_length);
void psa_set_key_type(psa_key_attributes_t *attributes, uint32_t type);
void psa_set_key_usage_flags(psa_key_attributes_t *attributes, uint32_t flags);
void psa_set_key_algorithm(psa_key_attributes_t *attributes, psa_algorithm_t alg);
void psa_set_key_lifetime(psa_key_attributes_t *attributes, uint32_t lifetime);
psa_status_t psa_import_key(const psa_key_attributes_t *attributes, const uint8_t *data,
                            size_t data_length, psa_key_id_t *key);
void psa_reset_key_attributes(psa_key_attributes_t *attributes);
psa_status_t psa_verify_hash(psa_key_id_t key, psa_algorithm_t alg, const uint8_t *hash,
                             size_t hash_length, const uint8_t *signature, size_t signature_length);
psa_status_t psa_destroy_key(psa_key_id_t key);

#endif
