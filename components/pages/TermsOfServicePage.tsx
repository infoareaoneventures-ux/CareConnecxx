import { SERVICE_FEE_PERCENT_LABEL } from '../../utils/pricing';
import React from 'react';
import { SiteHeader } from '../landing/SiteHeader';
import { Footer } from '../landing/Footer';

export const TermsOfServicePage: React.FC = () => (
  <div className="min-h-screen bg-paper-50">
    <SiteHeader />
    <main className="max-w-3xl mx-auto px-4 sm:px-6 py-10">
      <h1 className="font-display text-3xl font-semibold tracking-[-0.02em] text-ink-900 mb-2">Terms of Service</h1>
      <p className="text-sm text-ink-600 mb-8">Effective Date: February 7, 2026 &nbsp;·&nbsp; Version 1.0</p>

      <div className="prose prose-slate max-w-none space-y-6 text-sm leading-relaxed text-ink-600">

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">1. Agreement to Terms</h2>
          <p>By accessing or using the RosalyCares platform, website, and services (collectively, the "Services"), you agree to be bound by these Terms of Service. If you do not agree to these Terms, do not use our Services.</p>
          <p className="mt-2 font-medium">These Terms include a mandatory arbitration agreement and class action waiver in Section 17. Please read carefully.</p>
        </section>

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">2. Platform Nature</h2>
          <p>RosalyCares operates a technology platform that matches clients with care providers. <strong>Care providers are independent contractors, not employees of RosalyCares.</strong> We facilitate connections but do not employ care providers, provide medical care, or guarantee the quality of care provided.</p>
        </section>

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">3. Trust &amp; Safety</h2>
          <p>All care providers undergo criminal background checks, sex offender registry checks, reference checks, and credential verification via Checkr. Background checks have limitations — they may not reveal all criminal history and are point-in-time checks. We recommend you interview care providers before hiring and start with shorter visits to build trust.</p>
          <p className="mt-2">Client identity may be verified via Stripe Identity for fraud prevention purposes.</p>
        </section>

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">4. Payments &amp; Fees</h2>
          <ul className="list-disc pl-5 space-y-1">
            <li>All payments are processed through Stripe. The client's card is charged after the client approves the care provider's submitted hours, or when the review window closes.</li>
            <li>Care providers receive payment after the hours are approved. RosalyCares adds a {SERVICE_FEE_PERCENT_LABEL} service fee (minimum $1) to each visit's charge; the fee is shown before booking and on each timesheet.</li>
            <li><strong>Cancellation:</strong> a visit may be cancelled before it starts. A visit that did not take place is not charged.</li>
            <li>Hours are reviewed before any charge: the client may approve, propose a correction, or let the review window close; the care provider may accept or counter; unresolved cases are settled by RosalyCares.</li>
          </ul>
        </section>

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">5. SMS &amp; Electronic Communications</h2>
          <p>By providing your phone number and checking the SMS consent box during registration, you expressly consent to receive text messages (SMS/MMS) from RosalyCares and its AI care assistant at the number provided. This includes appointment reminders, care updates, and service notifications. Message and data rates may apply. You may opt out at any time by replying STOP. Message frequency varies.</p>
        </section>

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">6. Privacy &amp; Health-Related Information</h2>
          <p>RosalyCares safeguards the information families and care providers share as described in our Privacy Policy. RosalyCares is a non-medical care marketplace; it does not provide medical care and does not claim certification under HIPAA. By using our Services, you authorize RosalyCares to share necessary information with matched care providers and to process information for payment and operations.</p>
        </section>

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">7. Medical Disclaimer</h2>
          <p>Information on the Platform is not medical advice. RosalyCares does not provide clinical services or act as a healthcare provider. Always consult qualified healthcare professionals for medical decisions. For any medical emergency, call 911 immediately.</p>
        </section>

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">8. Limitation of Liability</h2>
          <p>TO THE MAXIMUM EXTENT PERMITTED BY LAW: RosalyCares is not liable for care provider actions, injuries during care, or property damage. RosalyCares' total liability is limited to fees paid in the last 12 months. The Platform is provided "AS IS" without warranties of any kind.</p>
        </section>

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">9. Account Termination</h2>
          <p>We may suspend or terminate your account for violation of these Terms, fraud, safety concerns, non-payment, or inactivity. You may terminate your account at any time by contacting support. Outstanding payment obligations survive termination.</p>
        </section>

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">10. Governing Law &amp; Dispute Resolution</h2>
          <p>These Terms are governed by the laws of the State of Illinois. Before filing a claim, message our team from your account (Message our team). Any unresolved dispute will be resolved through binding arbitration administered by the AAA in Chicago, Illinois. <strong>YOU AGREE TO BRING CLAIMS ONLY IN YOUR INDIVIDUAL CAPACITY</strong> and not as a plaintiff or class member in any class proceeding.</p>
        </section>

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">11. Changes to These Terms</h2>
          <p>We may modify these Terms at any time. We will post updated Terms on the Platform and notify you of material changes. Your continued use after changes indicates acceptance.</p>
        </section>

        <section>
          <h2 className="text-lg font-semibold text-ink-900 mb-2">12. Contact</h2>
          <p>RosalyCares &nbsp;·&nbsp; message our team from your account (Message our team in the menu).</p>
        </section>

        <p className="text-xs text-ink-400 pt-4 border-t hairline">BY USING ROSALYCARES SERVICES, YOU ACKNOWLEDGE THAT YOU HAVE READ, UNDERSTOOD, AND AGREE TO BE BOUND BY THESE TERMS OF SERVICE.</p>
      </div>
    </main>
    <Footer />
  </div>
);

export default TermsOfServicePage;
