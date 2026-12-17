import React from 'react';
import { ViewType } from '../../types';
import { CLIENT_MONTHLY_PRICE, CAREGIVER_ANNUAL_PRICE, fmtMoney } from '../../utils/pricing';
import { TextPreview } from './TextPreview';
import { TextEviacaresLink } from './TextEviacaresLink';

interface HeroSectionProps {
    onNavigate: (view: ViewType) => void;
}

// The landing page's first section. No claims: the headline and sub-line say
// what the product does, the small line states the two memberships from
// utils/pricing.ts (never a hand-typed amount). 2026-12-03: the text product
// is SHOWN (TextPreview: RosalyCares' real questions, replies labelled as
// examples) and families can start by texting (TextEviacaresLink); the care
// provider door moved into the small line so the hero keeps one primary action.
// 2026-12-17: headline, sub-line and "No app to download. Start with a text." are
// the founders' words.
export const HeroSection: React.FC<HeroSectionProps> = ({ onNavigate }) => {
    return (
        <section id="hero" className="relative overflow-hidden bg-paper-50">
            {/* Soft warm wash behind the phone — calm, no hard shapes */}
            <div className="absolute inset-x-0 bottom-0 h-[55%] pointer-events-none bg-gradient-to-b from-paper-50/0 to-paper-100" />

            <div className="relative z-10 max-w-6xl mx-auto px-6 pt-14 sm:pt-20 pb-16 grid lg:grid-cols-[1.15fr_1fr] gap-14 lg:gap-10 items-center">

                {/* Copy */}
                <div className="flex flex-col items-center lg:items-start text-center lg:text-left">
                    <h1 className="font-display text-[44px] sm:text-6xl lg:text-[64px] font-semibold leading-[1.02] tracking-[-0.03em] text-ink-900 mb-6">
                        Finding care for your loved one
                        <br />
                        <span className="text-ink-400">just got easier.</span>
                    </h1>

                    <p className="text-lg text-ink-600 mb-3 leading-relaxed max-w-md">
                        Tell Rosaly what your family needs. Meet background-checked local care providers,
                        interview them by video and book care that fits your schedule.
                    </p>
                    <p className="text-[15px] font-medium text-ink-900 mb-9">
                        No app to download. Start with a text.
                    </p>

                    {/* One CTA + one quiet way to start by text */}
                    <div className="flex flex-col sm:flex-row items-center gap-5 mb-7">
                        <button
                            onClick={() => onNavigate('client-apply')}
                            className="w-full sm:w-auto px-8 py-4 btn-depth-primary font-semibold rounded-full text-[15px]"
                        >
                            Find a care provider
                        </button>
                        <TextEviacaresLink />
                    </div>

                    {/* Single factual line — one fact per role, figures from utils/pricing.ts */}
                    <p className="text-[13px] text-ink-400 leading-relaxed">
                        Families: {fmtMoney(CLIENT_MONTHLY_PRICE)}/month, cancel anytime · Care Providers: background check required, {fmtMoney(CAREGIVER_ANNUAL_PRICE)}/year
                    </p>
                    {/* Own line: the mobile 44px touch-target rule would stretch it inside the sentence */}
                    <button
                        onClick={() => onNavigate('caregiver-apply')}
                        className="mt-1 text-[13px] text-ink-600 hover:text-ink-900 underline underline-offset-4 decoration-ink-400/60 transition-colors"
                    >
                        Apply as a care provider
                    </button>
                </div>

                {/* The text product, shown */}
                <TextPreview />
            </div>

            {/* ── Service-area caption (plain text; the city pages are gone) ── */}
            <div className="relative z-10 py-4 border-t hairline bg-paper-100">
                <p className="text-center text-ink-400 text-xs px-4">
                    Serving Santa Clara County —{' '}
                    {['San Jose', 'Santa Clara', 'Sunnyvale', 'Mountain View', 'Palo Alto', 'Cupertino', 'Los Gatos', 'Campbell', 'Milpitas'].map((city, i, arr) => (
                        <span key={city}>
                            <span className="text-ink-600">{city}</span>
                            {i < arr.length - 1 && <span className="mx-1.5 text-ink-400">·</span>}
                        </span>
                    ))}
                </p>
            </div>
        </section>
    );
};
