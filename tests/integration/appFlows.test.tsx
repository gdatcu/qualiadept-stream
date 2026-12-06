import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../src/App';

// Prevent real network fetches during component integration tests
vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn().mockResolvedValue({ value: null }),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn().mockResolvedValue({ remove: vi.fn() }),
    exitApp: vi.fn(),
  },
}));

describe('Layer 2 — Component Integration Flows', () => {
  it('switches language EN <-> RO on LoginScreen and persists preference', async () => {
    const user = userEvent.setup();
    render(<App />);

    // Switch to English explicitly
    const enBtn = screen.getByRole('button', { name: 'EN' });
    await user.click(enBtn);
    expect(screen.getByRole('button', { name: /Launch Demo Preview/i })).toBeInTheDocument();
    expect(localStorage.getItem('qualiadept_lang_default_v1')).toBe('en');

    // Switch to Romanian
    const roBtn = screen.getByRole('button', { name: 'RO' });
    await user.click(roBtn);
    expect(screen.getByRole('button', { name: /Demo/i })).toBeInTheDocument();
    expect(localStorage.getItem('qualiadept_lang_default_v1')).toBe('ro');
  });

  it('launches Demo Preview, navigates primary tabs, searches, and toggles My List persistence', async () => {
    const user = userEvent.setup();
    localStorage.setItem('qualiadept_lang_default_v1', 'en');
    render(<App />);

    // Launch Demo Preview
    await user.click(screen.getByRole('button', { name: /Launch Demo Preview/i }));

    // Hero banner & demo titles should render
    await waitFor(() => {
      expect(screen.getAllByText('Tears of Steel').length).toBeGreaterThan(0);
    });

    // Navigate to Series tab
    const seriesButtons = screen.getAllByRole('button', { name: /^Series$/i });
    await user.click(seriesButtons[0]);
    await waitFor(() => {
      expect(screen.getAllByText('Open Cinema Anthology').length).toBeGreaterThan(0);
    });

    // Navigate back to Home tab
    const homeButtons = screen.getAllByRole('button', { name: /^Home$/i });
    await user.click(homeButtons[0]);

    // Search via BrowseFilterBar input
    const searchInput = screen.getByPlaceholderText(/Search/i);
    await user.type(searchInput, 'Sintel');
    await waitFor(() => {
      expect(screen.getAllByText('Sintel').length).toBeGreaterThan(0);
    });

    // Clear search
    await user.clear(searchInput);

    // Open DetailModal from HeroBanner "More Info"
    const moreInfoBtn = await screen.findByRole('button', { name: /More Info/i });
    await user.click(moreInfoBtn);

    // Toggle favorite (My List) from DetailModal and check persistence
    await waitFor(() => {
      expect(screen.getAllByTitle(/Add to My List/i).length).toBeGreaterThan(0);
    });
    const favButtons = screen.getAllByTitle(/Add to My List/i);
    await user.click(favButtons[favButtons.length - 1]);

    await waitFor(() => {
      const savedFavs = JSON.parse(localStorage.getItem('qualiadept_demo_favorites') || '[]');
      expect(savedFavs.length).toBeGreaterThan(0);
    });
  });

  it('toggles advanced server URL input and password visibility on LoginScreen', async () => {
    const user = userEvent.setup();
    localStorage.setItem('qualiadept_lang_default_v1', 'en');
    render(<App />);

    const passwordInput = document.getElementById('qs-login-password') as HTMLInputElement;
    expect(passwordInput.type).toBe('password');

    const togglePwdBtn = screen.getByRole('button', { name: /Show password/i });
    await user.click(togglePwdBtn);
    expect(passwordInput.type).toBe('text');

    const serverToggle = screen.getByRole('button', { name: /Server:/i });
    await user.click(serverToggle);
    expect(document.getElementById('qs-login-server')).toBeInTheDocument();
  });
});
