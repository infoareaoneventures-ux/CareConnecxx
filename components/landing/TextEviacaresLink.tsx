import React from 'react';
import { useEviaPhone } from '../../lib/eviaPhone';
import { useDeviceClass } from '../../hooks/useDeviceClass';
import { buildSmsHref, formatPhoneForDisplay, SMS_BODY } from '../auth/onboarding/smsLink';

// "Start by text" on the public page (founder-approved 2026-12-03). The number
// is RosalyCares' own line from config/public (lib/eviaPhone.ts), never a
// build-time copy. A phone opens Messages with "Hey RosalyCares" ready to send;
// a computer shows the number to text. Nothing renders until the number loads.
export const TextEviacaresLink: React.FC<{ verb?: string; className?: string }> = ({
    verb = 'Or text',
    className = '',
}) => {
    const phone = useEviaPhone();
    const device = useDeviceClass();
    if (!phone) return null;

    const href = buildSmsHref(phone);
    const base = `text-ink-600 hover:text-ink-900 text-[15px] font-medium transition-colors ${className}`;

    if (device === 'mobile') {
        return <a href={href} className={base}>{verb} RosalyCares →</a>;
    }
    return (
        <p className={base}>
            {verb} “{SMS_BODY}” to{' '}
            <a href={href} className="text-ink-900 underline underline-offset-4 decoration-ink-400 whitespace-nowrap">
                {formatPhoneForDisplay(phone)}
            </a>
        </p>
    );
};
