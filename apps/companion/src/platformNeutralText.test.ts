// @ts-ignore Vitest executes source-boundary checks in Node.
import { readdirSync, readFileSync } from 'node:fs';
// @ts-ignore Vitest executes source-boundary checks in Node.
import { join, relative } from 'node:path';
// @ts-ignore Vitest executes source-boundary checks in Node.
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// 界面文字不把运行 daemon 的电脑叫作「Mac」（工单 #815）：后台服务也跑在 Linux 上，那里写「this Mac」不对。
// 写成「this computer / 这台电脑」。只在 macOS 上显示的文字可以写 Mac，要列在下面，并写明它靠什么只在 macOS 上显示。
const srcRoot = fileURLToPath(new URL('.', import.meta.url));

const MAC_ONLY_LINES: Record<string, RegExp> = {
  // 权限卡的 fix 只在某一项被拦时显示，被拦只出现在 platform === 'darwin' 的卡上（HostPermissionsSection.tsx）。
  'features/settings/hostPermissions.messages.ts': /System Settings|系统设置|restart the Mac|重启这台 Mac/,
};

// 指这台电脑的写法：this Mac、the Mac that…、这台 Mac、运行 daemon 的 Mac。不碰 macOS。
const HOST_AS_MAC = /\b(?:this|the|that|your|a) Mac\b|(?:这台|那台|的|你的|在) ?Mac(?![A-Za-z])/;

function catalogs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry: { name: string; isDirectory(): boolean }) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return catalogs(path);
    return entry.name.endsWith('.messages.ts') ? [path] : [];
  });
}

/** 去掉注释以后把这台电脑叫作 Mac 的行。 */
export function hostAsMacLines(source: string, macOnly?: RegExp): string[] {
  const withoutBlocks = source.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ''));
  return withoutBlocks.split('\n')
    .map((line, index) => ({ line: line.replace(/(^|[^:'"`])\/\/.*$/, '$1'), number: index + 1 }))
    .filter(({ line }) => HOST_AS_MAC.test(line) && !(macOnly?.test(line)))
    .map(({ line, number }) => `${number}: ${line.trim()}`);
}

describe('platform-neutral interface text', () => {
  it('calls the computer that runs the daemon "this computer", not "this Mac"', () => {
    const violations = catalogs(srcRoot)
      .map((path) => relative(srcRoot, path).split('\\').join('/'))
      .flatMap((path) => hostAsMacLines(readFileSync(join(srcRoot, path), 'utf8'), MAC_ONLY_LINES[path]).map((line) => `${path}:${line}`));
    expect(violations).toEqual([]);
  });

  it('finds "this Mac" and "这台 Mac" but not macOS or a comment', () => {
    expect(hostAsMacLines("// this Mac\nconst a = 'macOS privacy';\nconst b = 'The key stays on this Mac.';\nconst c = '这台 Mac 上';"))
      .toEqual(["3: const b = 'The key stays on this Mac.';", "4: const c = '这台 Mac 上';"]);
  });
});
