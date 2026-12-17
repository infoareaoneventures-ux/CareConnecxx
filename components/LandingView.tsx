import React from 'react';
import { ViewType } from '../types';
import { SEO, generateOrganizationSchema, generateServiceSchema } from './SEO';

// The ONE public page (founder, 2026-10-12): hero, "look into before you
// book", the eight services, a minimal footer. The other marketing sections
// (featured caregivers, features, FAQ, blog, stats, testimonial, sticky CTA)
// and the pages behind them (/how-it-works, /trust, /help, /family-faq, /blog,
// /care/*, /pricing) were placeholder content and are gone.
// 2026-12-03 (landing refresh, approved): the hero shows the text product and
// offers a start by text; two sections added ON this page — "How it works"
// (three real steps) and "Questions families ask" (six factual answers). Still
// no testimonials, counts, ratings or comparisons; still no separate pages.
import { HeroSection } from './landing/HeroSection';
import { HowItWorksSection } from './landing/HowItWorksSection';
import { TrustSafetySection } from './landing/TrustSafetySection';
import { QuestionsSection } from './landing/QuestionsSection';
import { ServicesSection } from './landing/ServicesSection';
import { BlogSection } from './landing/BlogSection';
import { Footer } from './landing/Footer';
import { SiteHeader } from './landing/SiteHeader';

interface LandingViewProps {
   onNavigate: (view: ViewType) => void;
}

export const LandingView: React.FC<LandingViewProps> = ({ onNavigate }) => {

   return (
      <div className="flex flex-col min-h-screen bg-paper-50 font-sans">
         <SEO
            title="Find a Care Provider in Santa Clara County"
            description="RosalyCares connects families in Santa Clara County with local care providers who have completed a background check. Non-medical help at home — start by text or on the site."
            keywords="senior care, child care, care provider, elderly care, in-home care, companionship, personal care, dementia care, Santa Clara County"
            schema={{
              '@context': 'https://schema.org',
              '@graph': [
                generateOrganizationSchema(),
                generateServiceSchema(),
                {
                  '@type': 'WebPage',
                  name: 'RosalyCares - Senior and Child Care Marketplace',
                  description: 'Connect with local care providers who have completed a background check. Matching by your care needs, schedule and distance.',
                  url: 'https://www.rosalycares.com/'
                }
              ]
            }}
         />

         <SiteHeader />

         <main className="flex-grow">
            <HeroSection onNavigate={onNavigate} />
            <HowItWorksSection onNavigate={onNavigate} />
            <TrustSafetySection onNavigate={onNavigate} />
            <ServicesSection onNavigate={onNavigate} />
            <QuestionsSection />
            <BlogSection />
            <Footer />
         </main>
      </div>
   );
};
