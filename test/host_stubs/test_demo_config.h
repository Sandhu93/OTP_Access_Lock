#ifndef HOST_TEST_DEMO_CONFIG_H
#define HOST_TEST_DEMO_CONFIG_H
/* Force-included by the native_grant environment. It claims the include guard of the real
 * (git-ignored, secret-bearing) demo_device_config.h so the host test never reads it, and
 * supplies the identifiers and public key of the vectors made by gen_vectors.mjs. */
#define DEMO_DEVICE_CONFIG_H
#include "vectors.h"
#define DEMO_TENANT_ID VECTOR_TENANT_ID
#define DEMO_LOCKER_ID VECTOR_LOCKER_ID
#define DEMO_SIGNING_KEY_ID VECTOR_KEY_ID
#define DEMO_SIGNING_PUBLIC_KEY VECTOR_PUBLIC_KEY
#define DEMO_SIGNING_PUBLIC_KEY_LEN 65U
#endif
