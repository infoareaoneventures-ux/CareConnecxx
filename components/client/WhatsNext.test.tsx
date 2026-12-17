import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import React from 'react';

// 2026-12-17 (founders): the first job is posted by the server once identity, membership and the care plan are done
// (functions/src/jobs/autoPostFirstJob.ts). The dashboard no longer asks the family to press "Post this job" and never
// writes a post itself.

const h = vi.hoisted(() => ({ createJobPost: vi.fn(async (..._args: unknown[]) => ({})) }));

vi.mock('../../hooks/useOnboardingProgress', () => ({
  useOnboardingProgress: () => ({
    carePlanPercent: 100, carePlanHint: 'All set', steps: [], currentStep: 'all-done', completedCount: 3,
    identityVerified: true, membershipActive: true, loading: false,
  }),
}));
vi.mock('../../services/stripeService', () => ({ startIdentityVerification: vi.fn() }));
vi.mock('../../services/api', () => ({ dbService: { createJobPost: h.createJobPost } }));

import { WhatsNext } from './WhatsNext';

beforeEach(() => { cleanup(); h.createJobPost.mockClear(); });

describe('WhatsNext — the job is posted by the server', () => {
  it('shows no "Post this job" step and writes no post', async () => {
    render(<WhatsNext uid="fam1" displayName="Hamse Y" onNavigate={() => {}} />);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText("Your job isn't posted yet")).toBeNull();
    expect(screen.queryByRole('button', { name: 'Post this job' })).toBeNull();
    expect(h.createJobPost).not.toHaveBeenCalled();
  });
});
