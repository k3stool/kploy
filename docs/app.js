(() => {
  const REPO = 'k3stool/kploy';
  const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
  const FALLBACK_TAG = 'v1.0.0';

  function formatMb(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatDateEs(iso) {
    if (!iso) return '';
    try {
      const date = new Date(iso);
      return date.toLocaleDateString('es-ES', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
    } catch {
      return '';
    }
  }

  // Copy buttons
  document.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', async () => {
      const text = button.getAttribute('data-copy');
      if (!text) return;
      const original = button.textContent;
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = '¡Copiado!';
        button.classList.add('copied');
      } catch {
        const temp = document.createElement('textarea');
        temp.value = text;
        temp.style.position = 'fixed';
        temp.style.opacity = '0';
        document.body.appendChild(temp);
        temp.select();
        document.execCommand('copy');
        document.body.removeChild(temp);
        button.textContent = '¡Copiado!';
        button.classList.add('copied');
      }
      window.setTimeout(() => {
        button.textContent = original;
        button.classList.remove('copied');
      }, 1800);
    });
  });

  // Tabs
  const tabButtons = Array.from(document.querySelectorAll('.tab-btn'));
  const tabPanels = Array.from(document.querySelectorAll('.tab-panel'));

  tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-tab');
      tabButtons.forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      tabPanels.forEach((panel) => {
        panel.classList.toggle('active', panel.id === targetId);
      });
    });
  });

  // Lightbox for screenshots
  const lightbox = document.getElementById('lightbox');
  const lightboxImg = document.getElementById('lightbox-img');
  const lightboxCaption = document.getElementById('lightbox-caption');
  const galleryTriggers = Array.from(document.querySelectorAll('[data-lightbox-src]'));
  let activeIndex = 0;

  function openLightbox(index) {
    if (!lightbox || !lightboxImg || !lightboxCaption || galleryTriggers.length === 0) return;
    activeIndex = (index + galleryTriggers.length) % galleryTriggers.length;
    const item = galleryTriggers[activeIndex];
    lightboxImg.src = item.getAttribute('data-lightbox-src') || '';
    lightboxImg.alt = item.getAttribute('data-lightbox-caption') || 'Captura de kploy';
    lightboxCaption.textContent = item.getAttribute('data-lightbox-caption') || '';
    lightbox.classList.add('open');
    lightbox.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
  }

  function closeLightbox() {
    if (!lightbox) return;
    lightbox.classList.remove('open');
    lightbox.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
  }

  galleryTriggers.forEach((trigger, index) => {
    trigger.addEventListener('click', () => openLightbox(index));
  });

  document.getElementById('lightbox-close')?.addEventListener('click', closeLightbox);
  document.getElementById('lightbox-prev')?.addEventListener('click', () => openLightbox(activeIndex - 1));
  document.getElementById('lightbox-next')?.addEventListener('click', () => openLightbox(activeIndex + 1));

  lightbox?.addEventListener('click', (event) => {
    if (event.target === lightbox) closeLightbox();
  });

  document.addEventListener('keydown', (event) => {
    if (!lightbox?.classList.contains('open')) return;
    if (event.key === 'Escape') closeLightbox();
    if (event.key === 'ArrowLeft') openLightbox(activeIndex - 1);
    if (event.key === 'ArrowRight') openLightbox(activeIndex + 1);
  });

  // Dynamic Latest Release hydration (graceful fallback to static latest links)
  async function hydrateLatestRelease() {
    try {
      const response = await fetch(API_LATEST, {
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!response.ok) return;
      const release = await response.json();
      const tag = release.tag_name || FALLBACK_TAG;
      const published = formatDateEs(release.published_at);

      document.querySelectorAll('[data-release-version]').forEach((el) => {
        el.textContent = tag;
      });

      const dateEl = document.getElementById('release-date');
      if (dateEl && published) {
        dateEl.textContent = `Publicado el ${published} · Binarios autocontenidos con verificación SHA-256`;
      }

      if (release.html_url) {
        document.querySelectorAll('[data-release-page]').forEach((a) => {
          a.setAttribute('href', release.html_url);
        });
      }

      const assets = Array.isArray(release.assets) ? release.assets : [];
      const findAsset = (name) => assets.find((a) => a.name === name);

      const linuxAsset = findAsset('kploy-linux-x64');
      const winAsset = findAsset('kploy-win-x64.exe');
      const sumsAsset = findAsset('SHA256SUMS.txt');

      if (linuxAsset?.browser_download_url) {
        document.querySelectorAll('[data-download-linux]').forEach((a) => {
          a.setAttribute('href', linuxAsset.browser_download_url);
        });
        const meta = document.getElementById('meta-linux');
        if (meta && linuxAsset.size) {
          meta.textContent = `${tag} · ${formatMb(linuxAsset.size)} · Sin Node.js`;
        }
      }

      if (winAsset?.browser_download_url) {
        document.querySelectorAll('[data-download-win]').forEach((a) => {
          a.setAttribute('href', winAsset.browser_download_url);
        });
        const meta = document.getElementById('meta-win');
        if (meta && winAsset.size) {
          meta.textContent = `${tag} · ${formatMb(winAsset.size)} · Sin Node.js`;
        }
      }

      if (sumsAsset?.browser_download_url) {
        document.querySelectorAll('[data-download-sums]').forEach((a) => {
          a.setAttribute('href', sumsAsset.browser_download_url);
        });
      }
    } catch {
      // Static /releases/latest/download/* links already work as fallback
    }
  }

  hydrateLatestRelease();
})();
