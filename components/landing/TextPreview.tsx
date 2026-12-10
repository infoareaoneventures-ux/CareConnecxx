import React from 'react';
import { BloomMark } from '../ui/BloomMark';

// The hero's phone (founder-approved 2026-12-03). The launch film was pulled
// on 2026-10-12 for playing an invented conversation, so the rule here is:
// every RosalyCares line is copied word for word from her fixed text
// (functions/src/agents/onboardingConversation.ts role question,
// familyIntakeScript.ts familyQuestion) and tests/publicCopyWording.test.ts
// checks they still appear there. The family's replies are examples and
// are labelled that way.
export type PreviewMessage = { from: 'eviacares' | 'family'; text: string };

export const PREVIEW_MESSAGES: readonly PreviewMessage[] = [
    { from: 'family', text: 'Hey RosalyCares' },
    { from: 'eviacares', text: 'Are you looking for care for a loved one, or are you a care provider looking for work?' },
    { from: 'family', text: 'Care for my mom' },
    { from: 'eviacares', text: 'How often do you need care — occasional, part-time, or full-time?' },
    { from: 'family', text: 'Part-time, a few weekday mornings' },
    { from: 'eviacares', text: 'Which days of the week, and what time of day — morning, afternoon, evening, or overnight? (You can also say the days are flexible.)' },
];

export const TextPreview: React.FC = () => (
    <figure className="w-full max-w-[340px] mx-auto">
        <div
            className="rounded-[2.75rem] bg-ink-900 p-2.5 shadow-[0_30px_60px_-20px_rgba(26,31,43,0.35)]"
            aria-label="Example text conversation with RosalyCares"
            role="img"
        >
            <div className="rounded-[2.25rem] bg-paper-50 overflow-hidden">
                {/* Conversation header */}
                <div className="flex flex-col items-center gap-1 pt-6 pb-3 border-b hairline bg-white/70">
                    <span className="w-9 h-9 rounded-full bg-paper-100 border hairline flex items-center justify-center text-ink-900">
                        <BloomMark className="w-5 h-5" />
                    </span>
                    <span className="text-[12px] font-semibold text-ink-900">RosalyCares</span>
                    <span className="text-[10px] text-ink-400">Text message</span>
                </div>

                {/* Bubbles */}
                <ol className="flex flex-col gap-2 px-3.5 py-4 text-left" aria-hidden="true">
                    {PREVIEW_MESSAGES.map((m, i) =>
                        m.from === 'eviacares' ? (
                            <li key={i} className="self-start max-w-[85%] rounded-2xl rounded-bl-md bg-white border hairline px-3 py-2 text-[12.5px] leading-snug text-ink-900">
                                {m.text}
                            </li>
                        ) : (
                            <li key={i} className="self-end max-w-[80%] flex flex-col items-end gap-0.5">
                                <span className="rounded-2xl rounded-br-md bg-ink-900 px-3 py-2 text-[12.5px] leading-snug text-white">
                                    {m.text}
                                </span>
                                <span className="text-[9.5px] uppercase tracking-wide text-ink-400 pr-1">Example</span>
                            </li>
                        )
                    )}
                </ol>
            </div>
        </div>
        <figcaption className="mt-4 text-center text-[12px] text-ink-400">
            A few of the questions RosalyCares texts. Replies are examples.
        </figcaption>
    </figure>
);
