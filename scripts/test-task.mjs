import { realpathSync, statSync } from 'node:fs';
import { createVitest } from 'vitest/node';

// Windows 的短路径和长路径都转换成同一个磁盘路径，再与 Vitest 的结果比对。
const canonicalPath = realpathSync.native;

async function run(files) {
  if (files.length === 0) {
    throw new Error('请提供至少一个测试文件路径。');
  }

  const requested = new Map();
  for (const file of files) {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`测试文件不存在或不是普通文件：${file}`);
    }
    requested.set(canonicalPath(file), file);
  }

  const vitest = await createVitest('test', {
    run: true,
    reporters: ['verbose'],
    allowOnly: false,
    passWithNoTests: false,
  });

  try {
    const specifications = await vitest.globTestSpecifications();
    const selected = specifications.filter(specification => requested.has(canonicalPath(specification.moduleId)));
    const discovered = new Set(selected.map(specification => canonicalPath(specification.moduleId)));
    for (const [path, file] of requested) {
      if (!discovered.has(path)) {
        throw new Error(`Vitest 未发现指定的测试文件：${file}`);
      }
    }

    await vitest.standalone();
    const { testModules, unhandledErrors } = await vitest.runTestSpecifications(selected);
    if (unhandledErrors.length > 0 || process.exitCode) {
      throw new Error('Vitest 执行失败，请查看上方报告。');
    }

    const completed = new Set();
    let passed = 0;
    for (const module of testModules) {
      const tests = [...module.children.allTests()];
      if (!module.ok() || tests.length === 0 || tests.some(test => test.result().state !== 'passed')) {
        throw new Error(`测试文件没有全部通过：${module.relativeModuleId}`);
      }
      completed.add(canonicalPath(module.moduleId));
      passed += tests.length;
    }
    for (const [path, file] of requested) {
      if (!completed.has(path)) {
        throw new Error(`指定的测试文件未执行：${file}`);
      }
    }
    return { fileCount: completed.size, passed };
  } finally {
    await vitest.close();
  }
}

try {
  const { fileCount, passed } = await run(process.argv.slice(2));
  console.log(`PASS (${fileCount} 个文件，${passed} 条用例)`);
} catch (error) {
  console.error(`验收失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
