import { readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';

const minimumCoverage = {
  'src/access': { lines: 92.9, statements: 92.9, functions: 92.5, branches: 76.8 },
  'src/lifecycle': { lines: 85.1, statements: 85.1, functions: 88.6, branches: 79 },
};

const summary = JSON.parse(readFileSync('coverage/coverage-summary.json', 'utf8'));

for (const [directory, minimums] of Object.entries(minimumCoverage)) {
  const prefix = resolve(directory) + sep;
  const files = Object.entries(summary)
    .filter(([file]) => file.startsWith(prefix))
    .map(([, coverage]) => coverage);

  if (files.length === 0) {
    console.error(`No coverage data found for ${directory}.`);
    process.exitCode = 1;
    continue;
  }

  for (const [metric, minimum] of Object.entries(minimums)) {
    let covered = 0;
    let total = 0;
    for (const file of files) {
      covered += file[metric].covered;
      total += file[metric].total;
    }

    const percent = total === 0 ? 100 : (covered / total) * 100;
    if (percent < minimum) {
      console.error(
        `${directory} ${metric} coverage is ${percent.toFixed(2)}% (${covered}/${total}), below ${minimum}%.`
      );
      process.exitCode = 1;
    }
  }
}
