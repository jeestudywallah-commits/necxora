import fs from 'fs';
import path from 'path';

export interface FirebaseAppletConfig {
  projectId?: string;
  appId?: string;
  apiKey?: string;
  authDomain?: string;
  databaseURL?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
}

export function parseJsDataText<T = any>(rawText: string): T | null {
  let body = String(rawText || '').trim();
  if (!body) return null;

  // Strip leading // line comments
  body = body.replace(/^(?:\s*\/\/[^\r\n]*\r?\n)+/, '').trim();

  // Strip optional trailing `export default <identifier>;`
  body = body.replace(/\s*export\s+default\s+[a-zA-Z_$][\w$]*\s*;?\s*$/, '').trim();

  // Strip leading `export default` or `export const/let/var <name> =`
  if (/^export\s+default\s+/i.test(body)) {
    body = body.replace(/^export\s+default\s+/i, '').trim();
  } else if (/^(?:export\s+)?(?:const|let|var)\s+[a-zA-Z_$][\w$]*\s*=\s*/i.test(body)) {
    body = body.replace(/^(?:export\s+)?(?:const|let|var)\s+[a-zA-Z_$][\w$]*\s*=\s*/i, '').trim();
  }

  // Strip trailing semicolon
  if (body.endsWith(';')) {
    body = body.slice(0, -1).trim();
  }

  if (!body) return null;
  try {
    return JSON.parse(body) as T;
  } catch {
    return null;
  }
}

export function serializeJsModule(data: unknown, namedExport?: string, pretty = true): string {
  const serialized = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  if (namedExport && /^[a-zA-Z_$][\w$]*$/.test(namedExport)) {
    return `// Auto-generated JavaScript module\nexport const ${namedExport} = ${serialized};\n\nexport default ${namedExport};\n`;
  }
  return `// Auto-generated JavaScript module\nexport default ${serialized};\n`;
}

export function readJsStoreWithMigration<T>(
  jsPath: string,
  legacyJsonPath?: string,
  fallback?: T
): T {
  try {
    if (fs.existsSync(jsPath)) {
      const parsed = parseJsDataText<T>(fs.readFileSync(jsPath, 'utf8'));
      if (parsed !== null) return parsed;
    }
    if (legacyJsonPath && fs.existsSync(legacyJsonPath)) {
      const parsed = parseJsDataText<T>(fs.readFileSync(legacyJsonPath, 'utf8'));
      if (parsed !== null) {
        writeJsStore(jsPath, parsed, { mode: 0o600, atomic: true, pretty: true });
        try {
          fs.unlinkSync(legacyJsonPath);
        } catch {
          // ignore non-fatal cleanup failure
        }
        return parsed;
      }
    }
  } catch {
    // fallback cleanly
  }
  return fallback as T;
}

export function writeJsStore(
  jsPath: string,
  data: unknown,
  options?: { mode?: number; atomic?: boolean; pretty?: boolean; namedExport?: string }
): void {
  const dir = path.dirname(jsPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const content = serializeJsModule(data, options?.namedExport, options?.pretty !== false);
  const mode = options?.mode ?? 0o600;
  if (options?.atomic) {
    const tmp = `${jsPath}.tmp`;
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    fs.renameSync(tmp, jsPath);
  } else {
    fs.writeFileSync(jsPath, content, { encoding: 'utf8', mode });
  }
}

export function loadFirebaseConfigFromDisk(): FirebaseAppletConfig {
  const jsCfgPath = path.resolve(process.cwd(), 'js', 'firebase-config.js');
  if (fs.existsSync(jsCfgPath)) {
    const parsed = parseJsDataText<FirebaseAppletConfig>(fs.readFileSync(jsCfgPath, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  }
  const jsonCfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(jsonCfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonCfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      return {};
    }
  }
  return {};
}
