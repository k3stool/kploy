import { readFileSync } from 'node:fs';

export interface ParsedEnvResult {
  vars: Record<string, string>;
  warnings: string[];
  lineCount: number;
}

const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidEnvKey(key: string): boolean {
  return ENV_KEY_REGEX.test(key.trim());
}

/**
 * Parses a standard .env file into key/value pairs suitable for a Kubernetes Secret.
 * Handles `export KEY=VAL`, single quotes, double quotes with escapes (\n, \r, \t, \"),
 * unquoted values with inline `# comments`, and skips blank/comment lines.
 */
export function parseEnvContent(content: string): ParsedEnvResult {
  const vars: Record<string, string> = {};
  const warnings: string[] = [];
  const lines = content.replace(/\r\n/g, '\n').split('\n');

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNum = idx + 1;
    const rawLine = lines[idx] ?? '';
    const trimmed = rawLine.trim();

    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const withoutExport = trimmed.startsWith('export ')
      ? trimmed.slice(7).trim()
      : trimmed;

    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) {
      warnings.push(`Línea ${lineNum}: formato inválido (falta "=").`);
      continue;
    }

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!isValidEnvKey(key)) {
      warnings.push(`Línea ${lineNum}: clave "${key}" no es válida para env.`);
      continue;
    }

    let rawVal = withoutExport.slice(eqIndex + 1).trim();

    if (rawVal.startsWith('"')) {
      // Double-quoted value (supports escapes and multiline)
      let buf = rawVal.slice(1);
      let closed = false;
      while (!closed) {
        let out = '';
        let escaped = false;
        for (let i = 0; i < buf.length; i += 1) {
          const ch = buf[i]!;
          if (escaped) {
            if (ch === 'n') out += '\n';
            else if (ch === 'r') out += '\r';
            else if (ch === 't') out += '\t';
            else out += ch;
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            closed = true;
            vars[key] = out;
            break;
          } else {
            out += ch;
          }
        }
        if (!closed) {
          if (idx + 1 < lines.length) {
            idx += 1;
            buf += `\n${lines[idx] ?? ''}`;
          } else {
            warnings.push(`Línea ${lineNum}: comilla doble sin cerrar en "${key}".`);
            vars[key] = out;
            closed = true;
          }
        }
      }
      continue;
    }

    if (rawVal.startsWith("'")) {
      // Single-quoted literal value
      let buf = rawVal.slice(1);
      while (!buf.includes("'") && idx + 1 < lines.length) {
        idx += 1;
        buf += `\n${lines[idx] ?? ''}`;
      }
      const endQuote = buf.indexOf("'");
      if (endQuote >= 0) {
        vars[key] = buf.slice(0, endQuote);
      } else {
        warnings.push(`Línea ${lineNum}: comilla simple sin cerrar en "${key}".`);
        vars[key] = buf;
      }
      continue;
    }

    // Unquoted value: strip inline comment preceded by whitespace
    const commentIdx = rawVal.search(/\s+#/);
    if (commentIdx >= 0) {
      rawVal = rawVal.slice(0, commentIdx).trim();
    }
    vars[key] = rawVal;
  }

  return {
    vars,
    warnings,
    lineCount: lines.length,
  };
}

export function loadEnvFile(filePath: string): ParsedEnvResult {
  const content = readFileSync(filePath, 'utf8');
  return parseEnvContent(content);
}

export function mergeEnvVars(
  ...maps: Array<Record<string, string> | undefined>
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const map of maps) {
    if (!map) continue;
    for (const [k, v] of Object.entries(map)) {
      merged[k] = v;
    }
  }
  return merged;
}

export function maskEnvValue(value: string): string {
  if (!value) return '(vacío)';
  if (value.length <= 4) return '••••';
  return `${value.slice(0, 2)}${'•'.repeat(Math.min(10, value.length - 2))}`;
}
