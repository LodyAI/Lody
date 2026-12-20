// Run inside Electron main. A helper process would query its own app's authorization.
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <node_api.h>

// Apple's completion handlers may run on a background queue. Only settle the
// deferred on the JS thread, and never replace Electron's notification delegate.
static void settle(napi_env env, napi_value callback, void *context, void *data) {
  if (!env) return;
  napi_value value;
  if (data) {
    napi_create_string_utf8(env, data, NAPI_AUTO_LENGTH, &value);
    napi_resolve_deferred(env, context, value);
  } else {
    napi_create_string_utf8(env, "Notification authorization unavailable", NAPI_AUTO_LENGTH, &value);
    napi_value error;
    napi_create_error(env, NULL, value, &error);
    napi_reject_deferred(env, context, error);
  }
}

static napi_value permission(napi_env env, bool request) {
  if (!NSBundle.mainBundle.bundleIdentifier.length) {
    napi_throw_error(env, NULL, "Notification authorization requires a bundled app");
    return NULL;
  }
  napi_deferred deferred;
  napi_value promise, name;
  napi_threadsafe_function result;
  if (napi_create_promise(env, &deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, "notificationPermission", NAPI_AUTO_LENGTH, &name) != napi_ok ||
      napi_create_threadsafe_function(env, NULL, NULL, name, 0, 1, NULL, NULL, deferred,
                                     settle, &result) != napi_ok) {
    napi_throw_error(env, NULL, "Cannot start notification authorization");
    return NULL;
  }
  napi_unref_threadsafe_function(env, result);
  void (^finish)(const char *) = ^(const char *status) {
    // Only string literals or NULL cross the queue.
    if (napi_call_threadsafe_function(result, (void *)status, napi_tsfn_nonblocking) != napi_closing)
      napi_release_threadsafe_function(result, napi_tsfn_release);
  };
  @try {
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    if (request) {
      [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound |
                                               UNAuthorizationOptionBadge
                            completionHandler:^(BOOL granted, NSError *error) {
        finish(error ? NULL : (granted ? "granted" : "denied"));
      }];
    } else {
      [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        if (!settings) return finish(NULL);
        switch (settings.authorizationStatus) {
          case UNAuthorizationStatusAuthorized: return finish("granted");
          case UNAuthorizationStatusDenied: return finish("denied");
          case UNAuthorizationStatusNotDetermined:
          case UNAuthorizationStatusProvisional: return finish("default");
          default: return finish(NULL);
        }
      }];
    }
  } @catch (NSException *exception) {
    finish(NULL);
  }
  return promise;
}

static napi_value readStatus(napi_env env, napi_callback_info info) {
  return permission(env, false);
}

static napi_value requestPermission(napi_env env, napi_callback_info info) {
  return permission(env, true);
}

NAPI_MODULE_INIT() {
  const napi_property_descriptor methods[] = {
    { .utf8name = "getPermissionStatus", .method = readStatus },
    { .utf8name = "requestPermission", .method = requestPermission },
  };
  napi_define_properties(env, exports, 2, methods);
  return exports;
}
