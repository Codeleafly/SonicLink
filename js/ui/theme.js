/**
 * Material You Dynamic Theme & Seed Color Controller.
 */

const STORAGE_THEME = 'soniclink-theme';
const STORAGE_HUE = 'soniclink-seed-hue';

export class ThemeManager {
  constructor() {
    this.theme = localStorage.getItem(STORAGE_THEME) || this._detectPreferredTheme();
    this.hue = Number(localStorage.getItem(STORAGE_HUE) || 192);
    this.apply();
  }

  _detectPreferredTheme() {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  }

  apply() {
    const root = document.documentElement;
    root.setAttribute('data-theme', this.theme);
    root.style.setProperty('--md-seed-h', String(this.hue));
  }

  toggleTheme() {
    this.theme = this.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem(STORAGE_THEME, this.theme);
    this.apply();
    return this.theme;
  }

  setHue(hue) {
    this.hue = Number(hue);
    localStorage.setItem(STORAGE_HUE, String(this.hue));
    this.apply();
  }
}
