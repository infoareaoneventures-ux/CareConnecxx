import React from 'react';
import { CLIENT_MONTHLY_PRICE, SERVICE_FEE_PERCENT_LABEL, fmtMoney } from '../../utils/pricing';
import { TextEviacaresLink } from './TextEviacaresLink';

// Six questions families ask before signing up (2026-12-03). Not the removed
// placeholder FAQ: every answer is a fact of the product, with its source —
//  membership  → hooks/useAccessGates.tsx (message / interview / booking / post
//                are the gated actions), PlanSelectModal renewal terms
//  rates + fee → utils/pricing.ts (founder 2026-09-19: provider keeps 100%)
//  checks      → Checkr before booking + yearly renewal, driving record with
//                Transportation (CLAUDE.md), Stripe Identity for families
//                (components/client/IdentityGateModal.tsx)
//  text/site   → one record, either channel (familyIntakeScript.ts)
//  care        → the services section's wording (non-medical, reminders only)
//  area        → familyIntakeScript.ts out-of-area waitlist reply
// Prices and the fee come from utils/pricing.ts, never typed by hand.
const QUESTIONS: { q: string; a: React.ReactNode }[] = [
    {
        q: 'What does the membership cover?',
        a: <>Telling RosalyCares what you need costs nothing. The membership, {fmtMoney(CLIENT_MONTHLY_PRICE)} a month, is what lets you post your request, message and interview care providers, and book them. It renews each month until you cancel, and you can cancel anytime from your Membership page.</>,
    },
    {
        q: 'How much do care providers charge?',
        a: <>Each care provider sets their own hourly rate, and you see it before you book. After each visit you approve the hours, and your card is charged that rate plus a {SERVICE_FEE_PERCENT_LABEL} service fee. The care provider keeps all of their rate.</>,
    },
    {
        q: 'Does every care provider have a background check?',
        a: 'Yes. Every care provider completes a background check by Checkr before families can book them, and it is renewed every year. Care providers who offer rides also have their driving record checked. Families confirm their identity too, through Stripe Identity.',
    },
    {
        q: 'Do I have to use text messages?',
        a: 'No. Everything works on the site too, and it is one account: start by text and finish on the site, or the other way round.',
    },
    {
        q: 'What kind of care is this?',
        a: 'Non-medical help at home, for seniors and for children: company, personal care, meals, rides, homework help and the other services above. Care providers can give medication reminders, but never administer or manage medication.',
    },
    {
        q: 'Where is RosalyCares available?',
        a: 'Santa Clara County, California: San Jose, Santa Clara, Sunnyvale, Mountain View, Palo Alto, Cupertino, Los Gatos, Campbell, Milpitas and the rest of the county. If you are outside the county, RosalyCares adds you to the waitlist and lets you know when it reaches your area.',
    },
];

export const QuestionsSection: React.FC = () => (
    <section id="questions" className="bg-paper-50 py-24 border-t hairline">
        <div className="max-w-3xl mx-auto px-6">
            <h2 className="font-display text-4xl md:text-[42px] font-semibold text-ink-900 mb-10 tracking-[-0.02em] text-center">
                Questions families ask
            </h2>

            <div className="border-t hairline">
                {QUESTIONS.map(({ q, a }) => (
                    <details key={q} className="group border-b hairline">
                        <summary className="flex items-center justify-between gap-6 min-h-[44px] py-5 cursor-pointer list-none [&::-webkit-details-marker]:hidden text-[17px] font-semibold text-ink-900 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ink-900 rounded-sm">
                            {q}
                            <span className="text-ink-400 text-2xl leading-none transition-transform group-open:rotate-45" aria-hidden="true">+</span>
                        </summary>
                        <p className="pb-6 pr-10 text-[15px] text-ink-600 leading-relaxed">{a}</p>
                    </details>
                ))}
            </div>

            <div className="mt-10 flex flex-col items-center gap-2 text-center">
                <p className="text-[15px] text-ink-600">Have another question?</p>
                <TextEviacaresLink verb="Text" />
            </div>
        </div>
    </section>
);
