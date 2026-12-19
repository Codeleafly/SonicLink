/**
 * Modal Dialogs, Share Link Handler & Snackbar Notifications.
 */
export function showSnackbar(message, durationMs = 2800) {
  const el = document.getElementById('snackbar');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(showSnackbar._timer);
  showSnackbar._timer = setTimeout(() => {
    el.classList.remove('show');
  }, durationMs);
}

export function openModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.add('open');
}

export function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.remove('open');
}

export function initModalCloseHandlers() {
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeModal(btn.getAttribute('data-close-modal'));
    });
  });

  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) {
        backdrop.classList.remove('open');
      }
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-backdrop.open').forEach((backdrop) => {
        backdrop.classList.remove('open');
      });
    }
  });
}

export async function shareCurrentLink() {
  const url = window.location.href;
  if (navigator.share) {
    try {
      await navigator.share({
        title: 'SonicLink — Offline Sound Messenger',
        text: 'Open SonicLink, turn on Airplane Mode if you like, and send me a message using sound waves!',
        url
      });
      return;
    } catch (_) {
      // Fallback to clipboard copy
    }
  }

  try {
    await navigator.clipboard.writeText(url);
    showSnackbar('Link copied! Open it on another phone to test sound chat.');
  } catch (_) {
    showSnackbar(`Share URL: ${url}`, 4000);
  }
}
