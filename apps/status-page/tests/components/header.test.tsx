// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vite-plus/test';
import { Header } from '@/components/header';
import type { Session } from '@/lib/session';
import { renderWithProviders } from '../helpers/render';

const visitor: Session = {
  viewer: 'visitor',
  name: null,
  signedInAt: null,
  canSignIn: true,
  passwordSignIn: true,
  providers: [],
  privateOnly: false,
};
const off = { enabled: false, siteKey: null };

function renderHeader(session: Session, showSignIn: boolean) {
  return renderWithProviders(
    <Header
      subscribers={off}
      session={session}
      visitorView={false}
      theme="dark"
      showSignIn={showSignIn}
    />,
  );
}

describe('Header', () => {
  it('holds the theme button', () => {
    renderHeader(visitor, false);
    expect(screen.getByRole('banner').querySelector('button[aria-label="Dark"]')).toBeTruthy();
  });

  it('keeps the theme button on a private page, where visitors get only the sign-in page', () => {
    renderHeader({ ...visitor, privateOnly: true }, false);
    expect(screen.getByRole('button', { name: 'Dark' })).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('links a visitor who can sign in to the sign-in page, and no one else', () => {
    const { unmount } = renderHeader(visitor, true);
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login');
    unmount();
    renderHeader(visitor, false);
    expect(screen.queryByRole('link', { name: 'Sign in' })).toBeNull();
  });

  it('shows the title alone without a logo, and the configured logo when there is one', () => {
    const { container, unmount } = renderHeader(visitor, false);
    expect(container.querySelector('a[href="/"] svg, a[href="/"] img')).toBeNull();
    unmount();
    const logo = 'https://status.example.com/logo.png';
    const view = renderWithProviders(
      <Header
        config={{ title: 'Lexi Status', logo }}
        subscribers={off}
        session={visitor}
        visitorView={false}
        showSignIn={false}
      />,
    );
    expect(view.container.querySelector('a[href="/"] img')?.getAttribute('src')).toBe(logo);
  });

  it('says nothing of what powers the page', () => {
    const { container } = renderHeader(visitor, true);
    expect(container.textContent).not.toMatch(/Powered by/i);
    expect(container.querySelector('footer')).toBeNull();
  });
});
