import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  buildZotEndpoint,
  detectZotExposedPorts,
  listDockerHubTags,
  listZotImages,
  searchDockerHub,
} from '../services/zot.js';
import type { RegistryImageEntry, ZotConfig } from '../types/k8s.js';
import { validateImageRef } from '../utils/validation.js';

export interface ImagePickerResult {
  image: string;
  fromZot: boolean;
  suggestedPorts: number[];
}

export interface ImagePickerModalProps {
  zotConfig: ZotConfig | null;
  currentImage: string;
  onSelect: (result: ImagePickerResult) => void;
  onCancel: () => void;
}

type PickerMode = 'list' | 'search-hub' | 'manual';

export const ImagePickerModal: React.FC<ImagePickerModalProps> = ({
  zotConfig,
  currentImage,
  onSelect,
  onCancel,
}) => {
  const [localImages, setLocalImages] = useState<RegistryImageEntry[]>([]);
  const [hubImages, setHubImages] = useState<RegistryImageEntry[]>([]);
  const [zotError, setZotError] = useState<string | null>(null);
  const [loadingLocal, setLoadingLocal] = useState(true);
  const [loadingHub, setLoadingHub] = useState(false);
  const [resolving, setResolving] = useState(false);

  const [mode, setMode] = useState<PickerMode>('list');
  const [cursor, setCursor] = useState(0);
  const [tagIndexByRepo, setTagIndexByRepo] = useState<Record<string, number>>(
    {},
  );
  const [hubQuery, setHubQuery] = useState('');
  const [manualInput, setManualInput] = useState(currentImage || '');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoadingLocal(true);
    listZotImages(zotConfig)
      .then(({ images, error: err }) => {
        if (!active) return;
        setLocalImages(images);
        setZotError(err);
      })
      .finally(() => {
        if (active) setLoadingLocal(false);
      });
    return () => {
      active = false;
    };
  }, [zotConfig]);

  // Combined list: ALWAYS local Zot server images FIRST, then Docker Hub results
  const combinedList = useMemo<RegistryImageEntry[]>(() => {
    return [...localImages, ...hubImages];
  }, [localImages, hubImages]);

  const getTagIdx = (entry: RegistryImageEntry): number => {
    const key = `${entry.source}/${entry.repository}`;
    return tagIndexByRepo[key] ?? 0;
  };

  const getSelectedTag = (entry: RegistryImageEntry): string => {
    const idx = getTagIdx(entry);
    return entry.tags[idx] ?? entry.selectedTag ?? 'latest';
  };

  const getFullRef = (entry: RegistryImageEntry): string => {
    const tag = getSelectedTag(entry);
    if (entry.source === 'local') {
      return `${entry.registryHost}/${entry.repository}:${tag}`;
    }
    return `${entry.repository}:${tag}`;
  };

  const confirmEntry = async (entry: RegistryImageEntry) => {
    setResolving(true);
    setError(null);
    try {
      const tag = getSelectedTag(entry);
      const fullRef = getFullRef(entry);
      let suggestedPorts: number[] = [];

      if (entry.source === 'local' && zotConfig) {
        suggestedPorts = await detectZotExposedPorts(
          zotConfig,
          entry.repository,
          tag,
        );
      }

      onSelect({
        image: fullRef,
        fromZot: entry.source === 'local',
        suggestedPorts,
      });
    } finally {
      setResolving(false);
    }
  };

  const runHubSearch = async (query: string) => {
    const trimmed = query.trim();
    if (!trimmed) return;
    setLoadingHub(true);
    setError(null);
    try {
      const results = await searchDockerHub(trimmed, 10);
      setHubImages(results);
      setMode('list');
      setCursor(localImages.length);
    } catch (err) {
      setError(
        `Error buscando en Docker Hub: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setLoadingHub(false);
    }
  };

  const loadTagsForHubEntry = async (entry: RegistryImageEntry) => {
    if (entry.source !== 'hub' || entry.tags.length > 1) return;
    setLoadingHub(true);
    try {
      const tags = await listDockerHubTags(entry.repository, 12);
      setHubImages((prev) =>
        prev.map((item) =>
          item.repository === entry.repository && item.source === 'hub'
            ? { ...item, tags, selectedTag: tags[0] ?? 'latest' }
            : item,
        ),
      );
    } finally {
      setLoadingHub(false);
    }
  };

  useInput((input, key) => {
    if (resolving) return;

    if (mode === 'search-hub') {
      if (key.escape) {
        setMode('list');
        setError(null);
        return;
      }
      if (key.return) {
        void runHubSearch(hubQuery);
        return;
      }
      if (key.backspace || key.delete) {
        setHubQuery((q) => q.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setHubQuery((q) => q + input);
      }
      return;
    }

    if (mode === 'manual') {
      if (key.escape) {
        setMode('list');
        setError(null);
        return;
      }
      if (key.return) {
        const check = validateImageRef(manualInput);
        if (!check.valid) {
          setError(check.error ?? 'Imagen inválida.');
          return;
        }
        const trimmed = manualInput.trim();
        const fromZot = Boolean(
          zotConfig &&
            trimmed.startsWith(`${buildZotEndpoint(zotConfig).authority}/`),
        );
        onSelect({
          image: trimmed,
          fromZot,
          suggestedPorts: [],
        });
        return;
      }
      if (key.backspace || key.delete) {
        setManualInput((m) => m.slice(0, -1));
        setError(null);
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setManualInput((m) => m + input);
        setError(null);
      }
      return;
    }

    if (key.escape) {
      onCancel();
      return;
    }

    const lower = input.toLowerCase();
    if (lower === 'h' || input === '/') {
      setMode('search-hub');
      setError(null);
      return;
    }
    if (lower === 'm') {
      setMode('manual');
      setError(null);
      return;
    }

    if (key.upArrow) {
      setCursor((c) => Math.max(0, c - 1));
      return;
    }
    if (key.downArrow) {
      setCursor((c) => Math.min(Math.max(0, combinedList.length - 1), c + 1));
      return;
    }

    const selected = combinedList[cursor];
    if (!selected) return;

    if (key.leftArrow || key.rightArrow) {
      if (selected.source === 'hub' && selected.tags.length <= 1) {
        void loadTagsForHubEntry(selected);
        return;
      }
      const repoKey = `${selected.source}/${selected.repository}`;
      const len = selected.tags.length;
      if (len > 1) {
        const delta = key.rightArrow ? 1 : -1;
        setTagIndexByRepo((prev) => ({
          ...prev,
          [repoKey]: ((prev[repoKey] ?? 0) + delta + len) % len,
        }));
      }
      return;
    }

    if (key.return) {
      void confirmEntry(selected);
    }
  });

  const visibleRows = 12;
  const scrollOffset = Math.max(
    0,
    Math.min(
      cursor - Math.floor(visibleRows / 2),
      Math.max(0, combinedList.length - visibleRows),
    ),
  );
  const slice = combinedList.slice(scrollOffset, scrollOffset + visibleRows);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        Seleccionar imagen — Zot local primero · Docker Hub / Manual
      </Text>

      {mode === 'search-hub' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Buscar en Docker Hub:{' '}
            <Text color="cyan" bold>
              {hubQuery || ' '}
            </Text>
            <Text color="yellow">█</Text>
          </Text>
          <Text dimColor>
            Ej: nginx, redis, postgres, node · Enter para buscar · Esc para volver
          </Text>
        </Box>
      ) : mode === 'manual' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Referencia manual (imagen:tag):{' '}
            <Text color="cyan" bold>
              {manualInput || ' '}
            </Text>
            <Text color="yellow">█</Text>
          </Text>
          <Text dimColor>
            Ej: 100.64.0.50:5000/mi-api:v1.2 · ghcr.io/org/app:1.0 · nginx:1.27-alpine
          </Text>
          <Text dimColor>Enter para usar · Esc para volver</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {loadingLocal ? (
            <Text color="yellow">⟳ Consultando servidor Zot local...</Text>
          ) : localImages.length === 0 ? (
            <Text dimColor>
              Sin imágenes en Zot{' '}
              {!zotConfig
                ? '(configura tu servidor Zot desde el dashboard con "g")'
                : '(catálogo vacío o Zot inaccesible)'}
            </Text>
          ) : (
            <Text color="green" bold>
              ★ {localImages.length} imagen(es) en Zot ({buildZotEndpoint(zotConfig!).baseUrl}) — primero en la lista
            </Text>
          )}

          {zotError ? <Text color="yellow">⚠ {zotError}</Text> : null}

          {loadingHub ? (
            <Text color="yellow">⟳ Consultando Docker Hub...</Text>
          ) : null}

          <Box flexDirection="column" marginTop={1}>
            {combinedList.length === 0 ? (
              <Text dimColor>
                Pulsa (h) para buscar en Docker Hub o (m) para escribir imagen:tag manualmente.
              </Text>
            ) : (
              slice.map((entry, idx) => {
                const absIdx = scrollOffset + idx;
                const active = absIdx === cursor;
                const tag = getSelectedTag(entry);
                const badge = entry.source === 'local' ? '[ZOT]' : '[HUB]';
                const tagHint =
                  entry.tags.length > 1
                    ? ` (${entry.tags.length} tags ←→)`
                    : entry.source === 'hub'
                      ? ' (←→ tags)'
                      : '';
                return (
                  <Text
                    key={`${entry.source}-${entry.repository}`}
                    color={
                      active
                        ? 'cyan'
                        : entry.source === 'local'
                          ? 'green'
                          : 'white'
                    }
                    bold={active}
                    wrap="truncate-end"
                  >
                    {active ? '▸ ' : '  '}
                    <Text color={entry.source === 'local' ? 'green' : 'blue'}>
                      {badge}
                    </Text>{' '}
                    {entry.source === 'local'
                      ? `${entry.registryHost}/${entry.repository}`
                      : entry.repository}
                    <Text color="yellow">:{tag}</Text>
                    <Text dimColor>{tagHint}</Text>
                  </Text>
                );
              })
            )}
          </Box>
        </Box>
      )}

      {resolving ? (
        <Box marginTop={1}>
          <Text color="yellow">⟳ Leyendo metadatos OCI de la imagen...</Text>
        </Box>
      ) : null}

      {error ? (
        <Box marginTop={1}>
          <Text color="red">✗ {error}</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>
          ↑↓: navegar · ←→: cambiar tag · Enter: seleccionar · (h): buscar en Hub · (m): escribir manual · Esc: volver
        </Text>
      </Box>
    </Box>
  );
};
