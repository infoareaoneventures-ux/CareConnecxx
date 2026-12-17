/**
 * ErrorBoundary chunk-load self-recovery.
 *
 * A stale SW-cached app shell referencing purged hashed chunks surfaces as
 * "Importing a module script failed." (Safari) when a lazy route loads. The
 * boundary must clear SW caches/registrations and reload — once per failing
 * chunk per minute, so a tab left open across two deploys recovers both times
 * but a genuinely broken deploy can't loop — and must not trigger on ordinary
 * render errors.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { RECOVERY_KEY, RECOVERY_WINDOW_MS, chunkKeyFromError } from '../utils/chunkRecovery';

vi.mock('../lib/sentry', () => ({ Sentry: { captureException: vi.fn() } }));

const Thrower = ({ message }: { message: string }) => {
    throw new Error(message);
};

const CHUNK_MSG = 'Importing a module script failed.';

let reloadSpy: ReturnType<typeof vi.fn>;
let cachesDelete: ReturnType<typeof vi.fn>;
let swUnregister: ReturnType<typeof vi.fn>;

beforeEach(() => {
    sessionStorage.clear();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    reloadSpy = vi.fn();
    Object.defineProperty(window, 'location', {
        value: { ...window.location, reload: reloadSpy },
        writable: true,
        configurable: true,
    });

    cachesDelete = vi.fn().mockResolvedValue(true);
    Object.defineProperty(window, 'caches', {
        value: { keys: vi.fn().mockResolvedValue(['evia-v4']), delete: cachesDelete },
        writable: true,
        configurable: true,
    });

    swUnregister = vi.fn().mockResolvedValue(true);
    Object.defineProperty(window.navigator, 'serviceWorker', {
        value: { getRegistrations: vi.fn().mockResolvedValue([{ unregister: swUnregister }]) },
        writable: true,
        configurable: true,
    });
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('ErrorBoundary chunk recovery', () => {
    it('clears caches, unregisters SWs, and reloads on a chunk-load error', async () => {
        render(
            <ErrorBoundary>
                <Thrower message={CHUNK_MSG} />
            </ErrorBoundary>
        );

        expect(screen.getByText(/updating to the latest version/i)).toBeTruthy();
        await waitFor(() => expect(reloadSpy).toHaveBeenCalled());
        expect(cachesDelete).toHaveBeenCalledWith('evia-v4');
        expect(swUnregister).toHaveBeenCalled();
        const stored = JSON.parse(sessionStorage.getItem(RECOVERY_KEY) || 'null');
        expect(stored.key).toBe(CHUNK_MSG);
        expect(typeof stored.at).toBe('number');
    });

    it('recovers on Chrome/Firefox dynamic-import failure messages too', async () => {
        render(
            <ErrorBoundary>
                <Thrower message="Failed to fetch dynamically imported module: https://x/assets/a.js" />
            </ErrorBoundary>
        );
        await waitFor(() => expect(reloadSpy).toHaveBeenCalled());
    });

    it('does not reload twice for the SAME chunk inside the window — falls back to the error card', async () => {
        sessionStorage.setItem(RECOVERY_KEY, JSON.stringify({ key: CHUNK_MSG, at: Date.now() - 5_000 }));
        render(
            <ErrorBoundary>
                <Thrower message={CHUNK_MSG} />
            </ErrorBoundary>
        );

        await waitFor(() => expect(screen.getByText(/something went wrong/i)).toBeTruthy());
        expect(reloadSpy).not.toHaveBeenCalled();
    });

    it('DOES reload again for a different chunk (second deploy while the tab stayed open)', async () => {
        const earlier = 'Failed to fetch dynamically imported module: https://www.rosalycares.com/assets/CaregiverFamiliesPage-OLD111.js';
        const later = 'Failed to fetch dynamically imported module: https://www.rosalycares.com/assets/CaregiverFamiliesPage-NEW222.js';
        sessionStorage.setItem(RECOVERY_KEY, JSON.stringify({ key: chunkKeyFromError(new Error(earlier)), at: Date.now() - 5_000 }));
        render(
            <ErrorBoundary>
                <Thrower message={later} />
            </ErrorBoundary>
        );
        await waitFor(() => expect(reloadSpy).toHaveBeenCalled());
        expect(JSON.parse(sessionStorage.getItem(RECOVERY_KEY) || 'null').key).toBe('https://www.rosalycares.com/assets/CaregiverFamiliesPage-NEW222.js');
    });

    it('DOES reload again for the same chunk once the window has passed', async () => {
        sessionStorage.setItem(RECOVERY_KEY, JSON.stringify({ key: CHUNK_MSG, at: Date.now() - RECOVERY_WINDOW_MS - 1 }));
        render(
            <ErrorBoundary>
                <Thrower message={CHUNK_MSG} />
            </ErrorBoundary>
        );
        await waitFor(() => expect(reloadSpy).toHaveBeenCalled());
    });

    it('shows the normal error card for non-chunk errors without reloading', () => {
        render(
            <ErrorBoundary>
                <Thrower message="Cannot read properties of undefined" />
            </ErrorBoundary>
        );

        expect(screen.getByText(/something went wrong/i)).toBeTruthy();
        expect(reloadSpy).not.toHaveBeenCalled();
    });
});
