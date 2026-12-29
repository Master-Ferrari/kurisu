//go:build darwin && cgo

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <arpa/inet.h>
#include <ctype.h>
#include <string.h>

extern void amadeusViewClosed(char *key);

typedef enum {
    AmaHostBlocked = 0,
    AmaHostPublic = 1,
    AmaHostPrivate = 2,
} AmaHostKind;

@interface AmaPage : WKWebView
@property(nonatomic, assign) BOOL passive;
@end

@implementation AmaPage
- (NSView *)hitTest:(NSPoint)point {
    return self.passive ? nil : [super hitTest:point];
}
@end

@interface AmaPluginView : NSObject <WKNavigationDelegate, NSWindowDelegate>
@property(nonatomic, copy) NSString *key;
@property(nonatomic, retain) AmaPage *page;
@property(nonatomic, retain) NSWindow *window;
@property(nonatomic, assign) BOOL allowPrivateTargets;
@end

// Accessed exclusively on the AppKit thread. The main window is captured
// before a secondary window can take focus.
static NSMutableDictionary<NSString *, AmaPluginView *> *views;
static NSWindow *hostWindow;

static BOOL parseCanonicalIPv4C(const char *s, int out[4]) {
    if (!s || !*s) return NO;
    int partIdx = 0;
    const char *p = s;
    while (partIdx < 4) {
        if (*p < '0' || *p > '9') return NO;
        const char *start = p;
        int val = 0;
        int digits = 0;
        while (*p >= '0' && *p <= '9') {
            if (digits >= 3) return NO;
            val = val * 10 + (*p - '0');
            p++;
            digits++;
        }
        if (digits > 1 && *start == '0') return NO;
        if (val < 0 || val > 255) return NO;
        out[partIdx++] = val;
        if (partIdx < 4) {
            if (*p != '.') return NO;
            p++;
        } else {
            if (*p != '\0') return NO;
        }
    }
    return YES;
}

static AmaHostKind classifyIPv4OctetsC(int a, int b, int c, int d) {
    (void)c;
    (void)d;
    if (a == 0 || (a == 169 && b == 254) || a >= 224) return AmaHostBlocked;
    if (a == 127 || a == 10 ||
        (a == 172 && b >= 16 && b <= 31) ||
        (a == 192 && b == 168) ||
        (a == 100 && b >= 64 && b <= 127)) {
        return AmaHostPrivate;
    }
    return AmaHostPublic;
}

static AmaHostKind classifyIPv6BytesC(const uint8_t b[16]) {
    BOOL allZero = YES;
    for (int i = 0; i < 16; i++) {
        if (b[i] != 0) { allZero = NO; break; }
    }
    if (allZero) return AmaHostBlocked; // ::

    BOOL isLoopback = (b[15] == 1);
    for (int i = 0; i < 15 && isLoopback; i++) {
        if (b[i] != 0) isLoopback = NO;
    }
    if (isLoopback) return AmaHostPrivate; // ::1

    BOOL isMapped = (b[10] == 0xff && b[11] == 0xff);
    for (int i = 0; i < 10 && isMapped; i++) {
        if (b[i] != 0) isMapped = NO;
    }
    if (isMapped) {
        return classifyIPv4OctetsC(b[12], b[13], b[14], b[15]);
    }

    BOOL prefix96Zero = YES;
    for (int i = 0; i < 12; i++) {
        if (b[i] != 0) { prefix96Zero = NO; break; }
    }
    if (prefix96Zero) return AmaHostBlocked;

    BOOL isTranslated = (b[8] == 0xff && b[9] == 0xff && b[10] == 0 && b[11] == 0);
    for (int i = 0; i < 8 && isTranslated; i++) {
        if (b[i] != 0) isTranslated = NO;
    }
    if (isTranslated) {
        return classifyIPv4OctetsC(b[12], b[13], b[14], b[15]);
    }

    BOOL isNAT64 = (b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b);
    for (int i = 4; i < 12 && isNAT64; i++) {
        if (b[i] != 0) isNAT64 = NO;
    }
    if (isNAT64) {
        return classifyIPv4OctetsC(b[12], b[13], b[14], b[15]);
    }

    if (b[0] == 0xfe && (b[1] & 0xc0) == 0x80) return AmaHostBlocked; // fe80::/10

    BOOL isAwsIMDSv6 = (b[0] == 0xfd && b[1] == 0x00 && b[2] == 0x0e && b[3] == 0xc2 &&
                        b[14] == 0x02 && b[15] == 0x54);
    for (int i = 4; i < 14 && isAwsIMDSv6; i++) {
        if (b[i] != 0) isAwsIMDSv6 = NO;
    }
    if (isAwsIMDSv6) return AmaHostBlocked; // fd00:ec2::254

    if (b[0] == 0xff) return AmaHostBlocked;
    if ((b[0] & 0xfe) == 0xfc) return AmaHostPrivate; // fc00::/7
    return AmaHostPublic;
}

static BOOL isAsciiAlnumC(char c) {
    return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
}

static BOOL isAllDigitsC(const char *s, size_t len) {
    if (len == 0) return NO;
    for (size_t i = 0; i < len; i++) {
        if (s[i] < '0' || s[i] > '9') return NO;
    }
    return YES;
}

static BOOL isHexLiteralC(const char *s, size_t len) {
    if (len < 3 || s[0] != '0' || s[1] != 'x') return NO;
    for (size_t i = 2; i < len; i++) {
        char c = s[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return NO;
    }
    return YES;
}

static BOOL endsWithC(const char *str, size_t strLen, const char *suffix) {
    size_t sfxLen = strlen(suffix);
    return strLen > sfxLen && memcmp(str + (strLen - sfxLen), suffix, sfxLen) == 0;
}

static AmaHostKind classifyHostC(const char *raw) {
    if (!raw || !*raw) return AmaHostBlocked;
    size_t rawLen = strlen(raw);
    if (rawLen == 0 || rawLen > 255) return AmaHostBlocked;

    char buf[260];
    for (size_t i = 0; i < rawLen; i++) {
        unsigned char uc = (unsigned char)raw[i];
        if (uc <= 0x20 || uc >= 0x7f || uc == '/' || uc == '?' || uc == '#' ||
            uc == '@' || uc == '\\' || uc == '%') {
            return AmaHostBlocked;
        }
        buf[i] = (uc >= 'A' && uc <= 'Z') ? (char)(uc + 32) : (char)uc;
    }
    buf[rawLen] = '\0';

    char *h = buf;
    size_t hLen = rawLen;
    if (h[0] == '[') {
        if (hLen <= 2 || h[hLen - 1] != ']') return AmaHostBlocked;
        h[hLen - 1] = '\0';
        h++;
        hLen -= 2;
        if (!strchr(h, ':')) return AmaHostBlocked;
    }
    if (hLen == 0 || strchr(h, '[') || strchr(h, ']')) return AmaHostBlocked;

    if (strchr(h, ':')) {
        if (strchr(h, '.')) {
            const char *lastColon = strrchr(h, ':');
            int tmp4[4];
            if (!lastColon || !parseCanonicalIPv4C(lastColon + 1, tmp4)) return AmaHostBlocked;
        }
        struct in6_addr addr6;
        if (inet_pton(AF_INET6, h, &addr6) != 1) return AmaHostBlocked;
        return classifyIPv6BytesC((const uint8_t *)&addr6);
    }

    if (hLen > 253) return AmaHostBlocked;
    int v4[4];
    if (parseCanonicalIPv4C(h, v4)) {
        return classifyIPv4OctetsC(v4[0], v4[1], v4[2], v4[3]);
    }

    if (h[hLen - 1] == '.') {
        h[--hLen] = '\0';
        if (hLen == 0 || h[hLen - 1] == '.' || parseCanonicalIPv4C(h, v4)) {
            return AmaHostBlocked;
        }
    }

    int labelCount = 0;
    const char *lastLabel = h;
    size_t lastLabelLen = 0;
    const char *p = h;
    while (1) {
        const char *dot = strchr(p, '.');
        size_t lblLen = dot ? (size_t)(dot - p) : strlen(p);
        if (lblLen == 0 || lblLen > 63) return AmaHostBlocked;
        if (!isAsciiAlnumC(p[0]) || !isAsciiAlnumC(p[lblLen - 1])) return AmaHostBlocked;
        for (size_t i = 0; i < lblLen; i++) {
            if (!isAsciiAlnumC(p[i]) && p[i] != '-') return AmaHostBlocked;
        }
        labelCount++;
        lastLabel = p;
        lastLabelLen = lblLen;
        if (!dot) break;
        p = dot + 1;
    }

    if (labelCount == 1) {
        if (isAllDigitsC(h, hLen) || isHexLiteralC(h, hLen)) return AmaHostBlocked;
        return AmaHostPrivate;
    }

    if (isAllDigitsC(lastLabel, lastLabelLen) || isHexLiteralC(lastLabel, lastLabelLen)) {
        return AmaHostBlocked;
    }
    BOOL validAlphaTLD = (lastLabelLen >= 2 && lastLabelLen <= 63);
    for (size_t i = 0; i < lastLabelLen && validAlphaTLD; i++) {
        if (lastLabel[i] < 'a' || lastLabel[i] > 'z') validAlphaTLD = NO;
    }
    BOOL validPunycodeTLD = (lastLabelLen >= 6 && lastLabelLen <= 63 &&
                             strncmp(lastLabel, "xn--", 4) == 0);
    if (!validAlphaTLD && !validPunycodeTLD) return AmaHostBlocked;

    if (endsWithC(h, hLen, ".local") ||
        endsWithC(h, hLen, ".lan") ||
        endsWithC(h, hLen, ".internal") ||
        endsWithC(h, hLen, ".home.arpa") ||
        endsWithC(h, hLen, ".localhost")) {
        return AmaHostPrivate;
    }
    return AmaHostPublic;
}

static AmaHostKind classifyURL(NSURL *url) {
    if (!url) return AmaHostBlocked;
    NSString *abs = url.absoluteString;
    if (!abs || abs.length == 0 || abs.length > 16384) return AmaHostBlocked;
    const char *rawUTF8 = abs.UTF8String;
    if (!rawUTF8) return AmaHostBlocked;
    for (const unsigned char *p = (const unsigned char *)rawUTF8; *p; p++) {
        if (*p <= 0x1f || *p == 0x7f || *p == '\\') return AmaHostBlocked;
    }
    NSString *scheme = url.scheme.lowercaseString;
    if (!([scheme isEqual:@"https"] || [scheme isEqual:@"http"])) return AmaHostBlocked;
    if (url.user || url.password || !url.host.length) return AmaHostBlocked;

    NSURLComponents *comp = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO];
    if (!comp || comp.user || comp.password || !comp.host.length) return AmaHostBlocked;
    if (comp.port != nil) {
        NSInteger portVal = comp.port.integerValue;
        if (portVal < 1 || portVal > 65535) return AmaHostBlocked;
    }
    return classifyHostC(comp.host.UTF8String);
}

@implementation AmaPluginView
- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    AmaHostKind kind = action.targetFrame ? classifyURL(action.request.URL) : AmaHostBlocked;
    BOOL valid = (kind == AmaHostPublic) || (kind == AmaHostPrivate && self.allowPrivateTargets);
    decisionHandler(valid ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)dispose {
    if (!views[self.key]) return;
    [[self retain] autorelease];
    [self.page stopLoading];
    self.page.navigationDelegate = nil;
    [self.page removeFromSuperview];
    self.window.delegate = nil;
    amadeusViewClosed((char *)self.key.UTF8String);
    [views removeObjectForKey:self.key];
}

- (void)windowWillClose:(NSNotification *)notification {
    [self dispose];
}

- (void)dealloc {
    [_key release];
    [_page release];
    [_window release];
    [super dealloc];
}
@end

static int runView(NSString *key, NSString *op, NSString *value, NSString *name,
                   int x, int y, int width, int height) {
    if (!views) views = [[NSMutableDictionary alloc] init];
    AmaPluginView *view = views[key];
    BOOL embedded = [op isEqual:@"embedded"];
    BOOL creating = embedded || [op isEqual:@"window"];
    NSURL *url = nil;
    AmaHostKind initialKind = AmaHostBlocked;
    if (creating || [op isEqual:@"navigate"]) {
        if (!value || value.length == 0 || value.length > 16384) return 2;
        url = [NSURL URLWithString:value];
        initialKind = classifyURL(url);
        if (initialKind == AmaHostBlocked) return 2;
    }
    if (creating) {
        if (!hostWindow) hostWindow = NSApp.mainWindow ?: NSApp.keyWindow;
        if (!hostWindow.contentView || view) return 2;
        view = [[[AmaPluginView alloc] init] autorelease];
        view.key = key;
        view.allowPrivateTargets = (initialKind == AmaHostPrivate);
        WKWebViewConfiguration *config = [[[WKWebViewConfiguration alloc] init] autorelease];
        config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
        config.preferences.javaScriptCanOpenWindowsAutomatically = NO;
        view.page = [[[AmaPage alloc] initWithFrame:NSZeroRect configuration:config] autorelease];
        view.page.navigationDelegate = view;
        view.page.allowsBackForwardNavigationGestures = YES;
        views[key] = view;
        if (embedded) {
            view.page.hidden = YES;
            [hostWindow.contentView addSubview:view.page positioned:NSWindowAbove relativeTo:nil];
        } else {
            NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                NSWindowStyleMaskResizable | NSWindowStyleMaskMiniaturizable;
            view.window = [[[NSWindow alloc] initWithContentRect:NSMakeRect(0,0,1024,720)
                styleMask:style backing:NSBackingStoreBuffered defer:NO] autorelease];
            view.window.releasedWhenClosed = NO;
            view.window.title = [@"Amadeus · " stringByAppendingString:name];
            view.window.contentView = view.page;
            view.window.delegate = view;
            [view.window center];
            [view.window makeKeyAndOrderFront:nil];
        }
    }
    if (!view) return [op isEqual:@"destroy"] ? 0 : 1;
    if (creating || [op isEqual:@"navigate"]) {
        view.allowPrivateTargets = (initialKind == AmaHostPrivate);
        [view.page loadRequest:[NSURLRequest requestWithURL:url]];
    } else if ([op isEqual:@"bounds"]) {
        NSView *parent = view.page.superview;
        if (view.window || !parent) return 2;
        CGFloat top = parent.isFlipped ? y : NSHeight(parent.bounds) - y - height;
        view.page.frame = NSMakeRect(x, top, width, height);
        view.page.autoresizingMask = NSViewMaxXMargin |
            (parent.isFlipped ? NSViewMaxYMargin : NSViewMinYMargin);
    } else if ([op isEqual:@"back"]) {
        if (view.page.canGoBack) [view.page goBack];
    } else if ([op isEqual:@"forward"]) {
        if (view.page.canGoForward) [view.page goForward];
    } else if ([op isEqual:@"reload"]) {
        [view.page reload];
    } else if ([op isEqual:@"passive"] || [op isEqual:@"interactive"]) {
        if (view.window) return 2;
        view.page.passive = [op isEqual:@"passive"];
        NSResponder *focus = view.page.window.firstResponder;
        if (view.page.passive && [focus isKindOfClass:[NSView class]] &&
            [(NSView *)focus isDescendantOf:view.page]) {
            [view.page.window makeFirstResponder:nil];
        }
    } else if ([op isEqual:@"hide"]) {
        if (view.window) [view.window orderOut:nil]; else view.page.hidden = YES;
    } else if ([op isEqual:@"show"]) {
        if (view.window) [view.window makeKeyAndOrderFront:nil]; else view.page.hidden = NO;
    } else if ([op isEqual:@"setZoom"]) {
        double z = value.doubleValue;
        if (z < 0.25 || z > 5.0) return 2;
        if (@available(macOS 11.0, *)) {
            view.page.pageZoom = z;
        }
    } else if ([op isEqual:@"destroy"]) {
        if (view.window) [view.window close]; else [view dispose];
    } else return 2;
    return 0;
}

int amaView(const char *key, const char *op, const char *value, const char *name,
            int x, int y, int width, int height) {
    __block int result = 2;
    void (^work)(void) = ^{
        @autoreleasepool {
            result = runView(@(key), @(op), @(value), @(name), x,y,width,height);
        }
    };
    if (NSThread.isMainThread) work();
    else dispatch_sync(dispatch_get_main_queue(), work);
    return result;
}

double amaViewZoom(const char *key) {
    __block double result = -1.0;
    void (^work)(void) = ^{
        @autoreleasepool {
            AmaPluginView *view = views ? views[@(key)] : nil;
            if (!view) return;
            if (@available(macOS 11.0, *)) {
                result = view.page.pageZoom;
            } else {
                result = 1.0;
            }
        }
    };
    if (NSThread.isMainThread) work();
    else dispatch_sync(dispatch_get_main_queue(), work);
    return result;
}
