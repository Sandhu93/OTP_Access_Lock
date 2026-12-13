#ifndef HOST_STUB_ESP_LOG_H
#define HOST_STUB_ESP_LOG_H
/* Host-side stand-in for ESP-IDF logging: the host test only checks verifier results. */
#define ESP_LOGE(tag, ...) ((void)(tag))
#define ESP_LOGW(tag, ...) ((void)(tag))
#define ESP_LOGI(tag, ...) ((void)(tag))
#define ESP_LOGD(tag, ...) ((void)(tag))
#define ESP_LOGV(tag, ...) ((void)(tag))
#endif
