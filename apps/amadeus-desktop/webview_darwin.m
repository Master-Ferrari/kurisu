//go:build darwin && cgo

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

extern void amadeusViewClosed(char *key);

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
@end

// Accessed exclusively on the AppKit thread. The main window is captured
// before a secondary window can take focus.
static NSMutableDictionary<NSString *, AmaPluginView *> *views;
static NSWindow *hostWindow;

static BOOL allowed(NSURL *url) {
    NSString *scheme = url.scheme.lowercaseString;
    return ([scheme isEqual:@"https"] || [scheme isEqual:@"http"]) &&
        url.host.length && !url.user && !url.password;
}

@implementation AmaPluginView
- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    BOOL valid = action.targetFrame && (!action.targetFrame.mainFrame || allowed(action.request.URL));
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
    NSURL *url = [NSURL URLWithString:value];
    if ((creating || [op isEqual:@"navigate"]) && !allowed(url)) return 2;
    if (creating) {
        if (!hostWindow) hostWindow = NSApp.mainWindow ?: NSApp.keyWindow;
        if (!hostWindow.contentView || view) return 2;
        view = [[[AmaPluginView alloc] init] autorelease];
        view.key = key;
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