#include "device_gateway.h"

#include <stdio.h>
#include <string.h>
#include <time.h>

#include "device_config.h"
#include "esp_event.h"
#include "esp_crt_bundle.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_sntp.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"
#include "grant_verifier.h"
#include "mqtt_client.h"
#include "nvs_flash.h"

static const char *TAG = "DEVICE_GATEWAY";
#define WIFI_CONNECTED_BIT BIT0
#define TELEMETRY_INTERVAL_MS 30000
#define COMMAND_BUFFER_SIZE 4096

static EventGroupHandle_t s_wifi_events;
static esp_mqtt_client_handle_t s_mqtt_client;
static lock_logic_context_t *s_lock_context;
static device_gateway_actuate_cb_t s_actuate_callback;
static volatile bool s_mqtt_connected;
static char s_commands_topic[192];
static char s_telemetry_topic[192];
static char s_events_topic[192];
static char s_wifi_ssid[33];
static char s_wifi_password[65];
static uint8_t s_command_buffer[COMMAND_BUFFER_SIZE];
static size_t s_command_length;
static size_t s_command_expected_length;
static int s_commands_subscription_msg_id;

/*
 * Grant results carry the grant and request IDs only when the verifier authenticated them,
 * so the backend can mark the matching request actuated or aborted. The IDs are restricted
 * to [0-9A-Za-z-] by the verifier and need no JSON escaping.
 */
static void publish_grant_event(const char *event_type, const char *reason,
                                const grant_verify_details_t *details)
{
    if (!s_mqtt_connected) {
        ESP_LOGW(TAG, "Cannot report %s: MQTT is disconnected", event_type);
        return;
    }
    char payload[384];
    int length;
    if (details != NULL && details->authenticated) {
        length = snprintf(payload, sizeof(payload),
                          "{\"event_type\":\"%s\",\"reason\":\"%s\",\"grant_id\":\"%s\",\"request_id\":\"%s\"}",
                          event_type, reason != NULL ? reason : "", details->grant_id, details->request_id);
    } else {
        length = snprintf(payload, sizeof(payload),
                          "{\"event_type\":\"%s\",\"reason\":\"%s\"}",
                          event_type, reason != NULL ? reason : "");
    }
    if (length > 0 && (size_t)length < sizeof(payload)) {
        esp_mqtt_client_publish(s_mqtt_client, s_events_topic, payload, length, 1, 0);
    }
}

static void publish_telemetry(void)
{
    if (!s_mqtt_connected || s_lock_context == NULL) return;
    char payload[320];
    const int length = snprintf(payload, sizeof(payload),
                                "{\"event_type\":\"heartbeat\",\"uptime_ms\":%lu,\"state\":\"%s\"}",
                                (unsigned long)(xTaskGetTickCount() * portTICK_PERIOD_MS),
                                lock_logic_state_name(s_lock_context->state));
    if (length > 0 && (size_t)length < sizeof(payload)) {
        esp_mqtt_client_publish(s_mqtt_client, s_telemetry_topic, payload, length, 1, 0);
    }
}

static void process_command(void)
{
    if (s_command_length == 0) return;
    const int64_t now_epoch = (int64_t)time(NULL);
    grant_verify_details_t details;
    const grant_verify_result_t result =
        grant_verifier_verify(s_lock_context, s_command_buffer, s_command_length, now_epoch, &details);
    if (result == GRANT_VERIFY_OK) {
        ESP_LOGI(TAG, "MQTT unlock grant verified; invoking actuator callback");
        /* Actuate before reporting so a slow or failed event publish cannot delay the unlock. */
        if (s_actuate_callback != NULL) s_actuate_callback();
        publish_grant_event("unlock_grant_accepted", "signature_and_claims_valid", &details);
    } else {
        ESP_LOGW(TAG, "MQTT unlock grant rejected: %s", grant_verify_result_name(result));
        publish_grant_event("unlock_grant_rejected", grant_verify_result_name(result), &details);
    }
    s_command_length = 0;
    s_command_expected_length = 0;
}

static void mqtt_event_handler(void *handler_args, esp_event_base_t base, int32_t event_id, void *event_data)
{
    (void)handler_args;
    (void)base;
    esp_mqtt_event_handle_t event = event_data;
    switch ((esp_mqtt_event_id_t)event_id) {
    case MQTT_EVENT_CONNECTED:
        s_mqtt_connected = true;
        s_commands_subscription_msg_id = esp_mqtt_client_subscribe(event->client, s_commands_topic, 1);
        if (s_commands_subscription_msg_id < 0) {
            ESP_LOGE(TAG, "MQTT subscribe request failed: topic=%s msg_id=%d", s_commands_topic, s_commands_subscription_msg_id);
        } else {
            ESP_LOGI(TAG, "MQTT subscribe requested: topic=%s qos=1 msg_id=%d; waiting for broker acknowledgement",
                     s_commands_topic, s_commands_subscription_msg_id);
        }
        publish_telemetry();
        ESP_LOGI(TAG, "MQTT connected; command delivery is not ready until SUBACK succeeds");
        break;
    case MQTT_EVENT_DISCONNECTED:
        s_mqtt_connected = false;
        s_commands_subscription_msg_id = 0;
        ESP_LOGW(TAG, "MQTT disconnected; lock remains fail-closed");
        break;
    case MQTT_EVENT_SUBSCRIBED: {
        const int granted_qos = event->data != NULL && event->data_len > 0
                                    ? (int)(uint8_t)event->data[0]
                                    : -1;
        const bool message_id_matches = event->msg_id == s_commands_subscription_msg_id;
        const bool rejected = !message_id_matches || granted_qos < 0 || granted_qos >= 0x80 ||
                              (event->error_handle != NULL &&
                               event->error_handle->error_type == MQTT_ERROR_TYPE_SUBSCRIBE_FAILED);
        if (!message_id_matches) {
            ESP_LOGW(TAG, "MQTT SUBACK message id mismatch: topic=%s expected=%d received=%d",
                     s_commands_topic, s_commands_subscription_msg_id, event->msg_id);
        }
        if (rejected) {
            ESP_LOGE(TAG, "MQTT command subscription rejected: topic=%s msg_id=%d granted_qos=0x%02X error_type=%d",
                     s_commands_topic, event->msg_id,
                     (unsigned)(granted_qos < 0 ? 0xFF : granted_qos),
                     event->error_handle != NULL ? (int)event->error_handle->error_type : -1);
        } else {
            ESP_LOGI(TAG, "MQTT command subscription acknowledged: topic=%s msg_id=%d granted_qos=%d",
                     s_commands_topic, event->msg_id, granted_qos);
        }
        break;
    }
    case MQTT_EVENT_ERROR:
        if (event->error_handle != NULL) {
            ESP_LOGE(TAG, "MQTT error: type=%d connect_return_code=%d tls_esp_err=0x%x tls_stack_err=0x%x sock_errno=%d",
                     (int)event->error_handle->error_type, (int)event->error_handle->connect_return_code,
                     (unsigned)event->error_handle->esp_tls_last_esp_err,
                     (unsigned)event->error_handle->esp_tls_stack_err,
                     event->error_handle->esp_transport_sock_errno);
        }
        break;
    case MQTT_EVENT_DATA:
        if (event->current_data_offset == 0) {
            s_command_length = 0;
            s_command_expected_length = 0;
            if (event->topic == NULL || event->topic_len != (int)strlen(s_commands_topic) ||
                memcmp(event->topic, s_commands_topic, event->topic_len) != 0) {
                ESP_LOGW(TAG, "Ignoring MQTT message on unexpected topic: received=%.*s expected=%s",
                         event->topic_len > 0 && event->topic != NULL ? event->topic_len : 0,
                         event->topic != NULL ? event->topic : "", s_commands_topic);
                break;
            }
            if (event->total_data_len <= 0 || event->total_data_len > COMMAND_BUFFER_SIZE) {
                ESP_LOGE(TAG, "Ignoring MQTT command with invalid payload size: topic=%s bytes=%d limit=%d",
                         s_commands_topic, event->total_data_len, COMMAND_BUFFER_SIZE);
                break;
            }
            s_command_expected_length = (size_t)event->total_data_len;
            ESP_LOGI(TAG, "MQTT command received: topic=%s bytes=%d qos=%d retain=%d dup=%d",
                     s_commands_topic, event->total_data_len, event->qos, event->retain, event->dup);
        } else if (event->current_data_offset != (int)s_command_length ||
                   event->total_data_len <= 0 ||
                   (size_t)event->total_data_len != s_command_expected_length) {
            ESP_LOGE(TAG, "MQTT command fragments out of order: offset=%d received=%d expected_offset=%zu total=%d expected_total=%zu",
                     event->current_data_offset, event->data_len, s_command_length,
                     event->total_data_len, s_command_expected_length);
            s_command_length = 0;
            s_command_expected_length = 0;
            break;
        }
        if (event->data == NULL || event->data_len <= 0 ||
            (size_t)event->current_data_offset + (size_t)event->data_len > s_command_expected_length) {
            ESP_LOGE(TAG, "Ignoring invalid MQTT command fragment: offset=%d bytes=%d expected_total=%zu",
                     event->current_data_offset, event->data_len, s_command_expected_length);
            s_command_length = 0;
            s_command_expected_length = 0;
            break;
        }
        memcpy(&s_command_buffer[event->current_data_offset], event->data, event->data_len);
        s_command_length = event->current_data_offset + event->data_len;
        if (s_command_length == s_command_expected_length) process_command();
        break;
    default:
        break;
    }
}

static void wifi_event_handler(void *arg, esp_event_base_t event_base, int32_t event_id, void *event_data)
{
    (void)arg;
    if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_DISCONNECTED) {
        const wifi_event_sta_disconnected_t *disconnected = event_data;
        ESP_LOGW(TAG, "Wi-Fi disconnected: reason=%d (201 no AP found, 15/204 wrong password); retrying",
                 disconnected != NULL ? (int)disconnected->reason : -1);
        xEventGroupClearBits(s_wifi_events, WIFI_CONNECTED_BIT);
        esp_wifi_connect();
    } else if (event_base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP) {
        ESP_LOGI(TAG, "Wi-Fi connected: got IP address");
        xEventGroupSetBits(s_wifi_events, WIFI_CONNECTED_BIT);
    }
}

/* Stores `header_value` under `key` when it is set and differs from what NVS holds (or NVS has
 * nothing). Returns ESP_ERR_NOT_FOUND when NVS has nothing and there is nothing to seed it with. */
static esp_err_t sync_preference(nvs_handle_t preferences, const char *key, const char *header_value,
                                 char *stored, size_t stored_size, bool *changed)
{
    size_t length = stored_size;
    const esp_err_t read_err = nvs_get_str(preferences, key, stored, &length);
    const bool header_set = header_value[0] != '\0';
    if (read_err == ESP_OK) {
        if (!header_set || strcmp(stored, header_value) == 0) return ESP_OK;
    } else if (read_err == ESP_ERR_NVS_NOT_FOUND) {
        if (!header_set) return ESP_ERR_NOT_FOUND;
    } else {
        return read_err;
    }
    const esp_err_t err = nvs_set_str(preferences, key, header_value);
    if (err != ESP_OK) return err;
    *changed = true;
    return ESP_OK;
}

static esp_err_t load_wifi_preferences(void)
{
    nvs_handle_t preferences;
    esp_err_t err = nvs_open("wifi_cfg", NVS_READWRITE, &preferences);
    if (err != ESP_OK) return err;

    /* The ignored local provisioning header is authoritative whenever it names a network: a new
     * SSID/password in the header takes effect on the next flash without erasing NVS. With an
     * empty header the previously stored values are used. NVS encryption is not enabled in this
     * demo profile. */
    bool changed = false;
    err = sync_preference(preferences, "ssid", DEMO_WIFI_SSID, s_wifi_ssid, sizeof(s_wifi_ssid), &changed);
    if (err == ESP_OK) {
        err = sync_preference(preferences, "password", DEMO_WIFI_PASSWORD, s_wifi_password,
                              sizeof(s_wifi_password), &changed);
    }
    if (err == ESP_OK && changed) err = nvs_commit(preferences);

    size_t ssid_length = sizeof(s_wifi_ssid);
    size_t password_length = sizeof(s_wifi_password);
    if (err == ESP_OK) err = nvs_get_str(preferences, "ssid", s_wifi_ssid, &ssid_length);
    if (err == ESP_OK) err = nvs_get_str(preferences, "password", s_wifi_password, &password_length);
    nvs_close(preferences);
    if (err != ESP_OK) return err;
    if (s_wifi_ssid[0] == '\0' || s_wifi_password[0] == '\0') return ESP_ERR_INVALID_STATE;
    ESP_LOGI(TAG, "Wi-Fi settings: ssid=\"%s\" (%s)", s_wifi_ssid,
             changed ? "updated from provisioning header" : "unchanged");
    return ESP_OK;
}

static esp_err_t start_wifi(void)
{
    esp_err_t preferences_result = load_wifi_preferences();
    if (preferences_result != ESP_OK) {
        ESP_LOGE(TAG, "Wi-Fi preferences are unavailable; provision the device and retry");
        return preferences_result;
    }
    s_wifi_events = xEventGroupCreate();
    if (s_wifi_events == NULL) return ESP_ERR_NO_MEM;
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();
    wifi_init_config_t init_config = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init_config));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event_handler, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event_handler, NULL));
    wifi_config_t wifi_config = {0};
    strlcpy((char *)wifi_config.sta.ssid, s_wifi_ssid, sizeof(wifi_config.sta.ssid));
    strlcpy((char *)wifi_config.sta.password, s_wifi_password, sizeof(wifi_config.sta.password));
    wifi_config.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi_config));
    ESP_ERROR_CHECK(esp_wifi_start());
    return ESP_OK;
}

static void gateway_task(void *arg)
{
    (void)arg;
    xEventGroupWaitBits(s_wifi_events, WIFI_CONNECTED_BIT, pdFALSE, pdTRUE, portMAX_DELAY);
    esp_sntp_setoperatingmode(SNTP_OPMODE_POLL);
    /* Cloudflare's public NTP anycast address avoids DNS dependence during TLS bootstrap. */
    esp_sntp_setservername(0, "162.159.200.1");
    ESP_LOGI(TAG, "Synchronizing clock with the public NTP service before MQTT TLS");
    esp_sntp_init();

    /* TLS certificate validity must be checked against a synchronized clock, and grants are only
     * valid against real time. lwIP keeps retrying the NTP request in the background, so wait for it
     * instead of giving up: a venue network may need a few attempts, and nothing else can recover
     * the gateway task. */
    const time_t minimum_valid_time = 1704067200; /* 2024-01-01 UTC */
    for (int waited_s = 0; time(NULL) < minimum_valid_time; ++waited_s) {
        if (waited_s > 0 && waited_s % 15 == 0) {
            ESP_LOGW(TAG, "Still waiting for NTP time (%d s); UDP port 123 to 162.159.200.1 must be reachable", waited_s);
        }
        vTaskDelay(pdMS_TO_TICKS(1000));
    }
    ESP_LOGI(TAG, "Clock synchronized: epoch=%lld", (long long)time(NULL));

    esp_mqtt_client_config_t mqtt_config = {
        .broker.address.uri = DEMO_MQTT_URI,
#if DEMO_MQTT_USE_SYSTEM_TRUST_STORE
        .broker.verification.crt_bundle_attach = esp_crt_bundle_attach,
        .credentials.username = DEMO_MQTT_USERNAME,
        .credentials.authentication.password = DEMO_MQTT_PASSWORD,
#else
        .broker.verification.certificate = DEMO_CA_CERT_PEM,
        .credentials.authentication.certificate = DEMO_DEVICE_CERT_PEM,
        .credentials.authentication.key = DEMO_DEVICE_KEY_PEM,
#endif
        .credentials.client_id = DEMO_MQTT_CLIENT_ID,
    };
    s_mqtt_client = esp_mqtt_client_init(&mqtt_config);
    if (s_mqtt_client == NULL) {
        ESP_LOGE(TAG, "MQTT client initialization failed");
        vTaskDelete(NULL);
        return;
    }
    ESP_ERROR_CHECK(esp_mqtt_client_register_event(s_mqtt_client, ESP_EVENT_ANY_ID, mqtt_event_handler, NULL));
    ESP_ERROR_CHECK(esp_mqtt_client_start(s_mqtt_client));
    while (true) {
        publish_telemetry();
        vTaskDelay(pdMS_TO_TICKS(TELEMETRY_INTERVAL_MS));
    }
}

esp_err_t device_gateway_start(lock_logic_context_t *lock_context,
                               device_gateway_actuate_cb_t actuate_callback)
{
    if (lock_context == NULL || actuate_callback == NULL) return ESP_ERR_INVALID_ARG;
    s_lock_context = lock_context;
    s_actuate_callback = actuate_callback;
    snprintf(s_commands_topic, sizeof(s_commands_topic), "locks/%s/%s/commands", DEMO_TENANT_ID, DEMO_LOCKER_ID);
    snprintf(s_telemetry_topic, sizeof(s_telemetry_topic), "locks/%s/%s/telemetry", DEMO_TENANT_ID, DEMO_LOCKER_ID);
    snprintf(s_events_topic, sizeof(s_events_topic), "locks/%s/%s/events", DEMO_TENANT_ID, DEMO_LOCKER_ID);
    esp_err_t nvs_result = nvs_flash_init();
    if (nvs_result == ESP_ERR_NVS_NO_FREE_PAGES || nvs_result == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        nvs_result = nvs_flash_init();
    }
    ESP_ERROR_CHECK(nvs_result);
    ESP_ERROR_CHECK(start_wifi());
    BaseType_t task_result = xTaskCreate(gateway_task, "device_gateway", 8192, NULL, 5, NULL);
    return task_result == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
