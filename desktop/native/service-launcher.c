// 后台服务的启动器（2026-12-11）。plist 的 BundleProgram 是它：launchd 拉起它，它马上 exec App 自己的程序
// Contents/MacOS/Bytezard Lead，参数和环境原样传下去（ProgramArguments、ELECTRON_RUN_AS_NODE=1），之后照旧是
// agent-boot.cjs（desktop/src/agent-boot.ts）。
//
// 为什么要它：App 没有 Team ID，macOS 给后台服务记的签名要求（LWCR）是 BundleProgram 的 cdhash。BundleProgram 以前是
// App 自己的程序，每次 App 更新都换，launchd 下一次拉起服务时 macOS 就杀掉新程序（OS_REASON_CODESIGNING，v1.17.0）。
// 这个文件不随 App 的版本变，编出来的字节也不变（desktop/scripts/build.mjs 固定了编译参数），cdhash 就不变。
// launchd 只核对它拉起的这个程序；exec 以后的 App 程序换了也照常跑（用测试 App 在 macOS 27.2 上试过）。
// exec 以后进程就是 App 的程序，「本地网络」等隐私设置照旧记在 Bytezard Lead 名下。
//
// 改这个文件会改 cdhash：App 下次打开时发现后台服务的指纹变了，重新注册一次，中间服务停大约 30 秒。不要随手改。
#include <libgen.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

// App 的程序名，和 desktop-builder.yml 的 productName 一样（测试核对）。
#define APP_PROGRAM "Bytezard Lead"
// EX_CONFIG：和 agent-boot 找不到运行包时一样，launchd 过 ThrottleInterval 再拉起。
#define EXIT_CONFIG 78

int main(int argc, char *argv[]) {
  (void)argc;
  char self[4096];
  uint32_t size = sizeof self;
  if (_NSGetExecutablePath(self, &size) != 0) {
    fputs("[service-launcher] the path of this program is too long\n", stderr);
    return EXIT_CONFIG;
  }
  char target[4096];
  if (strlcpy(target, dirname(self), sizeof target) >= sizeof target
      || strlcat(target, "/" APP_PROGRAM, sizeof target) >= sizeof target) {
    fputs("[service-launcher] the path of the app program is too long\n", stderr);
    return EXIT_CONFIG;
  }
  execv(target, argv);
  perror("[service-launcher] could not start " APP_PROGRAM);
  return EXIT_CONFIG;
}
