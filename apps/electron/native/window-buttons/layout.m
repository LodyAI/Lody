#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <node_api.h>

// Only match a live Electron content view. Never dereference a supplied pointer.
static NSWindow *windowForHandle(napi_env env, napi_value handle) {
  void *bytes;
  size_t size;
  if (napi_get_buffer_info(env, handle, &bytes, &size) != napi_ok || size != sizeof(void *)) return nil;
  void *view;
  memcpy(&view, bytes, size);
  for (NSWindow *window in NSApp.windows) {
    if ((__bridge void *)window.contentView == view) return window;
  }
  return nil;
}

// AppKit resets native button spacing on title changes as well as resizes.
// Keep the two offsets relative to Close, leaving Electron in charge of the
// group's origin. Correct the frames in the same layout pass, before display.
@interface LodyRailButtons : NSObject
- (instancetype)initWithWindow:(NSWindow *)window;
- (void)align;
- (void)restore;
@end

@implementation LodyRailButtons {
  __weak NSButton *_close;
  __weak NSButton *_minimize;
  __weak NSButton *_zoom;
  CGFloat _minimizeOffset;
  CGFloat _zoomOffset;
  BOOL _aligning;
}

- (instancetype)initWithWindow:(NSWindow *)window {
  self = [super init];
  if (!self) return nil;
  _close = [window standardWindowButton:NSWindowCloseButton];
  _minimize = [window standardWindowButton:NSWindowMiniaturizeButton];
  _zoom = [window standardWindowButton:NSWindowZoomButton];
  if (!_close || !_minimize || !_zoom || _close.superview != _minimize.superview ||
      _close.superview != _zoom.superview) return nil;

  _minimizeOffset = NSMinX(_minimize.frame) - NSMinX(_close.frame);
  _zoomOffset = NSMinX(_zoom.frame) - NSMinX(_close.frame);
  for (NSButton *button in @[_close, _minimize, _zoom]) {
    [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(frameChanged:)
                                                name:NSViewFrameDidChangeNotification object:button];
  }
  return self;
}

- (void)frameChanged:(NSNotification *)notification {
  [self align];
}

static void moveToX(NSButton *button, CGFloat x) {
  NSPoint origin = button.frame.origin;
  if (origin.x == x) return;
  origin.x = x;
  [button setFrameOrigin:origin];
}

- (void)align {
  if (_aligning || !_close || !_minimize || !_zoom) return;
  _aligning = YES;
  const CGFloat gap = 3;
  moveToX(_minimize, NSMaxX(_close.frame) + gap);
  moveToX(_zoom, NSMaxX(_minimize.frame) + gap);
  _aligning = NO;
}

- (void)restore {
  [[NSNotificationCenter defaultCenter] removeObserver:self];
  moveToX(_minimize, NSMinX(_close.frame) + _minimizeOffset);
  moveToX(_zoom, NSMinX(_close.frame) + _zoomOffset);
}
@end

static napi_value setCompact(napi_env env, napi_callback_info info) {
  size_t count = 2;
  napi_value args[2];
  bool compact;
  if (![NSThread isMainThread] ||
      napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 2 ||
      napi_get_value_bool(env, args[1], &compact) != napi_ok) {
    napi_throw_type_error(env, NULL, "Expected a window handle and compact flag on the main thread");
    return NULL;
  }

  NSWindow *window = windowForHandle(env, args[0]);
  static char layoutKey;
  LodyRailButtons *layout = window ? objc_getAssociatedObject(window, &layoutKey) : nil;
  if (compact) {
    if (!layout && window) {
      layout = [[LodyRailButtons alloc] initWithWindow:window];
      objc_setAssociatedObject(window, &layoutKey, layout, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    [layout align];
  } else if (layout) {
    [layout restore];
    objc_setAssociatedObject(window, &layoutKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
  napi_value result;
  napi_get_boolean(env, layout != nil, &result);
  return result;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "setCompact", NAPI_AUTO_LENGTH, setCompact, NULL, &fn);
  napi_set_named_property(env, exports, "setCompact", fn);
  return exports;
}
