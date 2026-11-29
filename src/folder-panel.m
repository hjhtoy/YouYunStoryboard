#import <AppKit/AppKit.h>

static void respond(id value) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:value
                                               options:NSJSONWritingFragmentsAllowed
                                                 error:nil];
  fwrite(data.bytes, 1, data.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

@interface FolderPanel : NSObject <NSApplicationDelegate>
@property(nonatomic) NSOpenPanel *panel;
@property(nonatomic) NSString *initialDirectory;
@property(nonatomic) BOOL showing;
@end

@implementation FolderPanel

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  self.panel = NSOpenPanel.openPanel;
  self.panel.title = @"选取文件夹";
  self.panel.message = @"选择包含 prompts 和 assets 的项目目录";
  self.panel.prompt = @"选取";
  self.panel.canChooseFiles = NO;
  self.panel.canChooseDirectories = YES;
  self.panel.allowsMultipleSelection = NO;
  self.panel.directoryURL = [NSURL fileURLWithPath:self.initialDirectory isDirectory:YES];
  respond(@YES);
  [NSThread detachNewThreadSelector:@selector(readRequests) toTarget:self withObject:nil];
}

- (void)readRequests {
  char *line = NULL;
  size_t capacity = 0;
  ssize_t length;
  while ((length = getline(&line, &capacity, stdin)) >= 0) {
    @autoreleasepool {
      NSData *data = [NSData dataWithBytes:line length:length];
      id directory = [NSJSONSerialization JSONObjectWithData:data
                                                     options:NSJSONReadingFragmentsAllowed
                                                       error:nil];
      dispatch_async(dispatch_get_main_queue(), ^{ [self chooseDirectory:directory]; });
    }
  }
  free(line);
  dispatch_async(dispatch_get_main_queue(), ^{ [NSApp terminate:nil]; });
}

- (void)chooseDirectory:(id)directory {
  if (self.showing || ![directory isKindOfClass:NSString.class]) {
    respond(NSNull.null);
    return;
  }
  self.showing = YES;
  if (![directory isEqualToString:self.panel.directoryURL.path]) {
    self.panel.directoryURL = [NSURL fileURLWithPath:directory isDirectory:YES];
  }
  [self.panel beginWithCompletionHandler:^(NSModalResponse response) {
    self.showing = NO;
    id result = response == NSModalResponseOK ? (id)self.panel.URL.path ?: NSNull.null : @"";
    if (NSApp.isActive) [NSApp hide:nil];
    respond(result);
  }];
}

@end

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc != 2) return 1;
    NSApplication *app = NSApplication.sharedApplication;
    __attribute__((objc_precise_lifetime)) FolderPanel *controller = [FolderPanel new];
    controller.initialDirectory = [NSString stringWithUTF8String:argv[1]];
    app.delegate = controller;
    [app run];
  }
}
