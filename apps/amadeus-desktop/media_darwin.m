//go:build darwin && cgo

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

// Decision helper shared by WKUIDelegate and Go unit tests.
// Returns 1 to grant, 0 to deny.
// captureType: 0 = camera, 1 = microphone, 2 = camera+microphone.
int amaAllowMediaCapture(const char *scheme, const char *host, int captureType) {
    if (captureType != 1 || !scheme) {
        return 0;
    }
    @autoreleasepool {
        NSString *proto = [[NSString stringWithUTF8String:scheme] lowercaseString];
        if ([proto isEqualToString:@"wails"]) {
            return 1;
        }
        if ([proto isEqualToString:@"http"] && host) {
            NSString *h = [[NSString stringWithUTF8String:host] lowercaseString];
            if ([h isEqualToString:@"localhost"] || [h isEqualToString:@"127.0.0.1"]) {
                return 1;
            }
        }
    }
    return 0;
}

#if defined(__MAC_12_0) && __MAC_OS_X_VERSION_MAX_ALLOWED >= __MAC_12_0

@interface AmaMediaPermissionMixin : NSObject <WKUIDelegate>
@end

@implementation AmaMediaPermissionMixin
- (void)webView:(WKWebView *)webView
    requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin
                          initiatedByFrame:(WKFrameInfo *)frame
                                      type:(WKMediaCaptureType)type
                           decisionHandler:(void (^)(WKPermissionDecision))decisionHandler API_AVAILABLE(macos(12.0)) {
    int captureType = 0;
    if (type == WKMediaCaptureTypeMicrophone) {
        captureType = 1;
    } else if (type == WKMediaCaptureTypeCameraAndMicrophone) {
        captureType = 2;
    }
    const char *scheme = origin.protocol ? origin.protocol.UTF8String : "";
    const char *host = origin.host ? origin.host.UTF8String : "";
    if (amaAllowMediaCapture(scheme, host, captureType)) {
        decisionHandler(WKPermissionDecisionGrant);
    } else {
        decisionHandler(WKPermissionDecisionDeny);
    }
}
@end

#endif

int amaInstallDarwinMediaPermissions(void) {
#if defined(__MAC_12_0) && __MAC_OS_X_VERSION_MAX_ALLOWED >= __MAC_12_0
    if (@available(macOS 12.0, *)) {
        Class wailsClass = objc_getClass("WailsContext");
        if (!wailsClass) {
            return 0;
        }
        SEL sel = @selector(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:);
        if (class_getInstanceMethod(wailsClass, sel) != NULL) {
            return 1;
        }
        Method m = class_getInstanceMethod([AmaMediaPermissionMixin class], sel);
        if (!m) {
            return 0;
        }
        return class_addMethod(wailsClass, sel, method_getImplementation(m), method_getTypeEncoding(m)) ? 1 : 0;
    }
#endif
    return 0;
}

int amaWailsContextHandlesMediaPermission(void) {
#if defined(__MAC_12_0) && __MAC_OS_X_VERSION_MAX_ALLOWED >= __MAC_12_0
    if (@available(macOS 12.0, *)) {
        Class wailsClass = objc_getClass("WailsContext");
        if (!wailsClass) {
            return 0;
        }
        SEL sel = @selector(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:);
        return class_getInstanceMethod(wailsClass, sel) != NULL ? 1 : 0;
    }
#endif
    return 0;
}
