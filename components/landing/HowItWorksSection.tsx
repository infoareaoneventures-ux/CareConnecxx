import React from 'react';
import { ViewType } from '../../types';
import { SERVICE_FEE_PERCENT_LABEL } from '../../utils/pricing';

interface HowItWorksSectionProps {
    onNavigate: (view: ViewType) => void;
}

// Three steps, each something the family path really does (2026-12-03):
// the scripted intake by text or the site wizard (familyIntakeScript.ts —
// the same questions, one at a time); care providers who completed the
// Checkr check apply to the posted request or are found in the family's
// matches; the interview is a video call whose link RosalyCares texts to both
// (functions/src/agents/interviewLinks.ts); hours are approved on the
// Timesheets page and charged through Stripe with the service fee from
// utils/pricing.ts. A section on the page, NOT a page — /how-it-works stays
// removed.
const STEPS: { title: string; body: React.ReactNode }[] = [
    {
        title: 'Tell RosalyCares what you need',
        body: 'By text or on the site: who the care is for, which days, and the kind of help. One question at a time.',
    },
    {
        title: 'Meet care providers near you',
        body: 'Care providers nearby who offer that help, and have completed a background check, apply to your request. Interview them on a video call before you decide.',
    },
    {
        title: 'Book, and pay after each visit',
        body: <>You approve the hours after each visit. Your card is charged the care provider’s rate plus a {SERVICE_FEE_PERCENT_LABEL} service fee, through Stripe.</>,
    },
];

export const HowItWorksSection: React.FC<HowItWorksSectionProps> = ({ onNavigate }) => (
    <section id="how-it-works" className="bg-white py-24 border-t hairline">
        <div className="max-w-6xl mx-auto px-6">
            <div className="text-center max-w-2xl mx-auto mb-14">
                <h2 className="font-display text-4xl md:text-[42px] font-semibold text-ink-900 mb-5 tracking-[-0.02em]">
                    How it works
                </h2>
                <p className="text-lg text-ink-600 leading-relaxed">
                    Text, site, or both. It’s the same account.
                </p>
            </div>

            <ol className="grid grid-cols-1 md:grid-cols-3 gap-6">
                {STEPS.map((step, i) => (
                    <li key={step.title} className="rounded-3xl bg-paper-50 border hairline p-8">
                        <span className="font-display text-3xl text-ink-400" aria-hidden="true">{i + 1}</span>
                        <h3 className="mt-4 mb-3 text-xl font-semibold text-ink-900 tracking-tight">{step.title}</h3>
                        <p className="text-[15px] text-ink-600 leading-relaxed">{step.body}</p>
                    </li>
                ))}
            </ol>

            <div className="mt-12 text-center">
                <button
                    onClick={() => onNavigate('client-apply')}
                    className="btn-depth-primary px-8 py-4 rounded-full font-semibold text-[15px] inline-flex items-center justify-center"
                >
                    Find a care provider
                </button>
            </div>
        </div>
    </section>
);
