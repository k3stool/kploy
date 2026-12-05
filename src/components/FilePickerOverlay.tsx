import React, { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface FilePickerOverlayProps {
  title: string;
  initialDir?: string;
  mode: 'env' | 'compose';
  onSelect: (filePath: string) => void;
  onCancel: () => void;
}

interface DirEntry {
  name: string;
  fullPath: string;
  isDir: boolean;
  highlighted: boolean;
}

function isPreferredFile(name: string, mode: 'env' | 'compose'): boolean {
  const lower = name.toLowerCase();
  if (mode === 'env') {
    return lower === '.env' || lower.startsWith('.env.') || lower.endsWith('.env');
  }
  return (
    lower.includes('compose') &&
    (lower.endsWith('.yml') || lower.endsWith('.yaml'))
  );
}

export const FilePickerOverlay: React.FC<FilePickerOverlayProps> = ({
  title,
  initialDir,
  mode,
  onSelect,
  onCancel,
}) => {
  const [currentDir, setCurrentDir] = useState(resolve(initialDir || process.cwd()));
  const [cursor, setCursor] = useState(0);
  const [manualMode, setManualMode] = useState(false);
  const [manualPath, setManualPath] = useState('');
  const [error, setError] = useState<string | null>(null);

  const entries = useMemo<DirEntry[]>(() => {
    const result: DirEntry[] = [];
    const parent = dirname(currentDir);
    if (parent !== currentDir) {
      result.push({
        name: '..',
        fullPath: parent,
        isDir: true,
        highlighted: false,
      });
    }
    try {
      const names = readdirSync(currentDir);
      const dirs: DirEntry[] = [];
      const preferred: DirEntry[] = [];
      const others: DirEntry[] = [];

      for (const name of names) {
        if (name === 'node_modules' || name === '.git') continue;
        const fullPath = join(currentDir, name);
        try {
          const st = statSync(fullPath);
          if (st.isDirectory()) {
            dirs.push({ name, fullPath, isDir: true, highlighted: false });
          } else if (st.isFile()) {
            const pref = isPreferredFile(name, mode);
            const item: DirEntry = {
              name,
              fullPath,
              isDir: false,
              highlighted: pref,
            };
            if (pref) preferred.push(item);
            else others.push(item);
          }
        } catch {
          // ignore unreadable entries
        }
      }

      preferred.sort((a, b) => a.name.localeCompare(b.name));
      dirs.sort((a, b) => a.name.localeCompare(b.name));
      others.sort((a, b) => a.name.localeCompare(b.name));
      result.push(...preferred, ...dirs, ...others);
    } catch {
      // ignore
    }
    return result;
  }, [currentDir, mode]);

  const visibleRows = 14;
  const scrollOffset = Math.max(
    0,
    Math.min(cursor - Math.floor(visibleRows / 2), Math.max(0, entries.length - visibleRows)),
  );
  const visibleEntries = entries.slice(scrollOffset, scrollOffset + visibleRows);

  useInput((input, key) => {
    if (manualMode) {
      if (key.escape) {
        setManualMode(false);
        setError(null);
        return;
      }
      if (key.return) {
        const resolved = resolve(currentDir, manualPath.trim());
        if (!existsSync(resolved) || statSync(resolved).isDirectory()) {
          setError(`Archivo no encontrado: ${resolved}`);
          return;
        }
        onSelect(resolved);
        return;
      }
      if (key.backspace || key.delete) {
        setManualPath((prev) => prev.slice(0, -1));
        setError(null);
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setManualPath((prev) => prev + input);
        setError(null);
      }
      return;
    }

    if (key.escape) {
      onCancel();
      return;
    }
    if (key.upArrow) {
      setCursor((c) => Math.max(0, c - 1));
      setError(null);
      return;
    }
    if (key.downArrow) {
      setCursor((c) => Math.min(Math.max(0, entries.length - 1), c + 1));
      setError(null);
      return;
    }
    if (input === '/' || input.toLowerCase() === 'p') {
      setManualMode(true);
      setManualPath('');
      setError(null);
      return;
    }
    if (key.return) {
      const selected = entries[cursor];
      if (!selected) return;
      if (selected.isDir) {
        setCurrentDir(selected.fullPath);
        setCursor(0);
        setError(null);
      } else {
        const lowerName = selected.name.toLowerCase();
        if (
          mode === 'compose' &&
          (lowerName === 'containerfile' ||
            lowerName.startsWith('containerfile.') ||
            lowerName === 'dockerfile' ||
            lowerName.startsWith('dockerfile.'))
        ) {
          setError(
            'Selecciona el archivo compose (.yml/.yaml); kploy detecta los Containerfile automáticamente desde el compose.',
          );
          return;
        }
        onSelect(selected.fullPath);
      }
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="yellow">
        {title}
      </Text>
      <Text dimColor>Carpeta: {currentDir}</Text>

      {manualMode ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Ruta del archivo:{' '}
            <Text color="cyan" bold>
              {manualPath || ' '}
            </Text>
            <Text color="yellow">█</Text>
          </Text>
          <Text dimColor>Enter para cargar · Esc para volver al explorador</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {visibleEntries.length === 0 ? (
            <Text dimColor>(Directorio vacío)</Text>
          ) : (
            visibleEntries.map((entry, idx) => {
              const absoluteIdx = scrollOffset + idx;
              const active = absoluteIdx === cursor;
              const prefix = entry.isDir ? '📁 ' : entry.highlighted ? '★ ' : '  ';
              return (
                <Text
                  key={entry.fullPath}
                  color={
                    active
                      ? 'cyan'
                      : entry.highlighted
                        ? 'green'
                        : entry.isDir
                          ? 'blue'
                          : 'white'
                  }
                  bold={active || entry.highlighted}
                >
                  {active ? '▸ ' : '  '}
                  {prefix}
                  {entry.name}
                  {entry.isDir && entry.name !== '..' ? '/' : ''}
                </Text>
              );
            })
          )}
        </Box>
      )}

      {error ? (
        <Box marginTop={1}>
          <Text color="red">✗ {error}</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>
          ↑↓: navegar · Enter: abrir/elegir · (/): escribir ruta manual · Esc: cancelar
        </Text>
      </Box>
    </Box>
  );
};
