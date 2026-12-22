const { existsSync, readFileSync } = require('node:fs');

/**
 * Turn the quarantine list's mocha entries into a mocha `grep` that excludes exactly those full titles.
 * Entries for other adapters are ignored: their runners apply them.
 */
module.exports = (path) => {
  const entries = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).tests : [];
  const names = entries
    .filter(({ adapter }) => adapter === 'mocha')
    .map(({ name }) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return { count: names.length, grep: names.length > 0 ? `^(?!(?:${names.join('|')})$)` : undefined };
};
