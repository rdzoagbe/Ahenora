/**
 * The avatar library's optional CSS feature stays unused, and its parser stays patched.
 *
 * react-native-svg 15 depends on css-select 5, which holds css-what at 6.x and
 * domutils at 3.x. Both have advisories with no patched release in those lines
 * (css-what below 8.1.0, domutils below 4.1.0), so `overrides` in package.json
 * lifts css-select to 7 under react-native-svg, which takes the fixed versions.
 *
 * react-native-svg does not ask for css-select 7, so that lift is only safe
 * while nothing loads the code that uses it: the `react-native-svg/css` entry.
 * The app draws avatars with `SvgXml` from the main entry, which never touches
 * css-select. One import of the CSS entry would run a parser pairing nobody
 * has tested, on every phone, with the next update.
 *
 * So this walks the source for that import, and reads the lockfile so the
 * patched versions cannot quietly slide back.
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..');

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, found);
    else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) found.push(full);
  }
  return found;
}

/**
 * Any quoted module name that reaches the CSS entry or the parser packages,
 * however it is loaded: `from`, a bare `import '…'`, `require`, `import()`,
 * `jest.requireActual`, a deep path, or a backtick string.
 */
const FORBIDDEN =
  /['"`](?:react-native-svg\/(?:css|(?:src|lib\/[^'"`]*)\/css)|css-select|css-what|domutils)(?:\/[^'"`]*)?['"`]/;
/** The CSS-only names; importing one from the main entry throws at render. */
const CSS_NAMES = /\b(SvgCss|SvgCssUri|SvgWithCss|SvgWithCssUri|inlineStyles|LocalSvg|WithLocalSvg|loadLocalRawResource)\b/;

/** True only for a plain x.y.z release at or above the floor; a prerelease fails. */
function atLeast(version: string, floor: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const a = version.split('.').map(Number);
  const b = floor.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

describe('the SVG CSS parser', () => {
  const files = [
    ...sourceFiles(path.join(ROOT, 'app')),
    ...sourceFiles(path.join(ROOT, 'src')),
  ];

  it('finds the app source', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('is never imported by the app', () => {
    const offenders = files.filter((file) => {
      const text = fs.readFileSync(file, 'utf8');
      if (FORBIDDEN.test(text)) return true;
      return /['"]react-native-svg['"]/.test(text) && CSS_NAMES.test(text);
    });
    expect(offenders.map((f) => path.relative(ROOT, f))).toEqual([]);
  });

  it('knows an import when it sees one', () => {
    const caught = [
      "import x from 'react-native-svg/css'",
      "import 'react-native-svg/css'",
      "import { SvgCss } from 'react-native-svg/css/index'",
      "require('react-native-svg/src/css')",
      "require('react-native-svg/lib/commonjs/css/css')",
      'require(`css-select`)',
      "jest.requireActual('css-what')",
      "import('domutils/lib/index')",
    ];
    const allowed = [
      "import { SvgXml } from 'react-native-svg'",
      "import x from 'react-native-svg-transformer'",
      "import y from 'css-selector-tokenizer'",
    ];
    expect(caught.filter((line) => !FORBIDDEN.test(line))).toEqual([]);
    expect(allowed.filter((line) => FORBIDDEN.test(line))).toEqual([]);
  });

  it('refuses a prerelease or an old version', () => {
    expect(atLeast('8.1.0', '8.1.0')).toBe(true);
    expect(atLeast('4.1.2', '4.1.0')).toBe(true);
    expect(atLeast('8.1.0-rc.1', '8.1.0')).toBe(false);
    expect(atLeast('6.2.2', '8.1.0')).toBe(false);
    expect(atLeast('', '4.1.0')).toBe(false);
  });

  it('is installed at the patched versions', () => {
    const lock = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'),
    ) as { packages: Record<string, { version?: string }> };
    const floors: Record<string, string> = { 'css-what': '8.1.0', domutils: '4.1.0' };
    for (const [name, floor] of Object.entries(floors)) {
      const copies = Object.entries(lock.packages).filter(
        ([key]) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`),
      );
      expect(copies.length).toBeGreaterThan(0);
      // Every copy counts: a new package that brings its own css-select 5 would
      // nest an unpatched copy, and that is a finding, not something to allow.
      const unpatched = copies
        .filter(([, entry]) => !atLeast(entry.version ?? '', floor))
        .map(([key, entry]) => `${key}@${entry.version} is below ${floor}`);
      expect(unpatched).toEqual([]);
    }
  });
});
