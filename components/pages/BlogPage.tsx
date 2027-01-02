import React, { useState, useEffect } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, Clock, Tag, ArrowRight } from 'lucide-react';
import { BloomMark } from '../ui/BloomMark';
import { ViewType } from '../../types';
import { Footer } from '../landing/Footer';
import { blogArticles, getBlogArticle, BlogArticle } from '../../utils/blogData';
import { parseArticleBody } from '../../utils/blogFormat';
import { blogService, BlogPost } from '../../services/blogService';
import { appPage, articlePage } from '../../utils/publicPages';
import { applyPageHead } from '../../utils/headManager';
import { Button } from '../ui/Button';

interface BlogPageProps {
  onNavigate: (view: ViewType) => void;
}

function firestorePostToArticle(post: BlogPost): BlogArticle {
  return {
    slug: post.slug,
    title: post.title,
    metaDescription: post.metaDescription,
    category: post.category,
    readTime: post.readTime,
    publishDate: post.publishDate,
    intro: post.intro,
    sections: post.sections,
    ctaHeading: post.ctaHeading,
    ctaBody: post.ctaBody,
    heroImageUrl: post.heroImageUrl,
    authorName: post.authorName,
  };
}

// The published posts in Firestore (the admin editor's). Four states, never a guess: the five built-in
// guides render at once; a slug that is not built in waits for this load, shows "not found" only once
// the load has CONFIRMED it, and offers a retry when the load fails (public search fix, 2027-01-02 —
// before, a rejected request was swallowed and a valid slug could flash a false "Article not found").
type PostsState =
  | { status: 'pending' }
  | { status: 'ready'; posts: BlogPost[] }
  | { status: 'failed' };

export const BlogPage: React.FC<BlogPageProps> = ({ onNavigate }) => {
  const { slug } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const [posts, setPosts] = useState<PostsState>({ status: 'pending' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false; // a late answer after navigating away never lands
    setPosts({ status: 'pending' });
    blogService.getPublished().then(
      loaded => { if (!cancelled) setPosts({ status: 'ready', posts: loaded }); },
      () => { if (!cancelled) setPosts({ status: 'failed' }); },
    );
    return () => { cancelled = true; };
  }, [attempt]);

  const staticSlugs = new Set(blogArticles.map(a => a.slug));
  const firestoreArticles = (posts.status === 'ready' ? posts.posts : [])
    .filter(p => !staticSlugs.has(p.slug))
    .map(firestorePostToArticle);
  const allArticles = [...blogArticles, ...firestoreArticles].sort(
    (a, b) => new Date(b.publishDate).getTime() - new Date(a.publishDate).getTime()
  );

  const builtIn = slug ? getBlogArticle(slug) : undefined;
  const article = slug ? (builtIn ?? firestoreArticles.find(a => a.slug === slug) ?? null) : null;
  const loadedArticle = article && !builtIn ? article : null;
  const confirmedMissing = !!slug && !article && posts.status === 'ready';
  const unavailable = !!slug && !article && posts.status === 'failed';

  // The head for what App's owner cannot know statically: a Firestore article, or a confirmed miss.
  useEffect(() => {
    if (loadedArticle) applyPageHead(articlePage(loadedArticle));
    else if (confirmedMissing || unavailable) applyPageHead(appPage('Article not found · RosalyCares'));
  }, [loadedArticle, confirmedMissing, unavailable]);

  if (slug && !article) {
    return (
      <div className="min-h-screen bg-paper-50 flex items-center justify-center">
        <div className="text-center">
          {posts.status === 'pending' ? (
            <p className="text-ink-600">Loading…</p>
          ) : unavailable ? (
            <>
              <p className="text-ink-600 mb-4">We couldn't load this article right now.</p>
              <div className="flex gap-3 justify-center">
                <Button onClick={() => setAttempt(n => n + 1)}>Try again</Button>
                <Button variant="secondary" onClick={() => navigate('/blog')}>Back to Blog</Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-ink-600 mb-4">Article not found.</p>
              <Button onClick={() => navigate('/blog')}>Back to Blog</Button>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-paper-50 font-sans">
      {article ? (
        <ArticleView article={article} allArticles={allArticles} onNavigate={onNavigate} />
      ) : (
        <BlogIndex articles={allArticles} loadFailed={posts.status === 'failed'} onRetry={() => setAttempt(n => n + 1)} onNavigate={onNavigate} />
      )}
    </div>
  );
};

const BlogIndex: React.FC<{ articles: BlogArticle[]; loadFailed: boolean; onRetry: () => void; onNavigate: (view: ViewType) => void }> = ({ articles, loadFailed, onRetry, onNavigate }) => {
  return (
    <>
      <header className="sticky top-0 z-50 bg-paper-50/95 backdrop-blur-sm border-b hairline">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex justify-between items-center h-16">
          <div className="flex items-center space-x-2 cursor-pointer" onClick={() => onNavigate('landing')}>
            <BloomMark className="text-ink-900 w-5 h-5" />
            <span className="font-display text-xl font-semibold text-ink-900">RosalyCares</span>
          </div>
          <Button size="sm" onClick={() => onNavigate('client-signup')}>Find Care</Button>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-16">
        <div className="mb-12">
          <p className="text-sm font-semibold text-ink-400 uppercase tracking-widest mb-3">Resources</p>
          <h1 className="font-display text-4xl md:text-5xl font-semibold text-ink-900 tracking-[-0.02em] mb-4">Senior Care Guides</h1>
          <p className="text-xl text-ink-600 max-w-2xl">
            Practical guidance for Bay Area families navigating in-home senior care — from hiring your first caregiver to managing advanced dementia at home.
          </p>
        </div>

        {loadFailed && (
          <div className="mb-8 flex items-center gap-4 rounded-xl bg-white border hairline p-4 text-sm text-ink-600">
            <span>Some newer articles couldn't be loaded right now.</span>
            <Button size="sm" variant="secondary" onClick={onRetry}>Try again</Button>
          </div>
        )}

        <div className="grid md:grid-cols-2 gap-8">
          {articles.map(article => (
            <Link
              key={article.slug}
              to={`/blog/${article.slug}`}
              className="block bg-white border hairline rounded-2xl overflow-hidden hover:shadow-md transition-all group"
            >
              <div className="p-7">
                <div className="flex items-center gap-3 mb-4">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-paper-100 border hairline text-ink-600 text-xs font-semibold">
                    <Tag className="w-3 h-3" />
                    {article.category}
                  </span>
                  <span className="flex items-center gap-1 text-xs text-ink-400">
                    <Clock className="w-3 h-3" />
                    {article.readTime} min read
                  </span>
                </div>
                <h2 className="font-display text-xl font-semibold text-ink-900 mb-3 leading-snug transition-colors">
                  {article.title}
                </h2>
                <p className="text-ink-600 text-sm leading-relaxed line-clamp-3">
                  {article.intro}
                </p>
                <div className="mt-5 flex items-center gap-1.5 text-ink-600 group-hover:text-ink-900 text-sm font-medium transition-colors">
                  Read article <ArrowRight className="w-4 h-4" />
                </div>
              </div>
            </Link>
          ))}
        </div>
      </main>

      <Footer />
    </>
  );
};

const ArticleView: React.FC<{ article: BlogArticle; allArticles: BlogArticle[]; onNavigate: (view: ViewType) => void }> = ({ article, allArticles, onNavigate }) => {
  return (
    <>
      <header className="sticky top-0 z-50 bg-paper-50/95 backdrop-blur-sm border-b hairline">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex justify-between items-center h-16">
          <div className="flex items-center gap-3">
            <Link
              to="/blog"
              className="flex items-center gap-1.5 text-ink-600 hover:text-ink-900 text-sm font-medium transition-colors"
            >
              <ArrowLeft className="w-4 h-4" /> Blog
            </Link>
            <span className="text-ink-400">|</span>
            <div className="flex items-center space-x-2 cursor-pointer" onClick={() => onNavigate('landing')}>
              <BloomMark className="text-ink-900 w-4 h-4" />
              <span className="font-display text-lg font-semibold text-ink-900">RosalyCares</span>
            </div>
          </div>
          <Button size="sm" onClick={() => onNavigate('client-signup')}>Find Care</Button>
        </div>
      </header>

      <main className="max-w-3xl mx-auto px-4 sm:px-6 py-12">
        {/* Article header */}
        <div className="mb-10">
          <div className="flex items-center gap-3 mb-5">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-paper-100 border hairline text-ink-600 text-xs font-semibold">
              <Tag className="w-3 h-3" />
              {article.category}
            </span>
            <span className="flex items-center gap-1 text-xs text-ink-400">
              <Clock className="w-3 h-3" />
              {article.readTime} min read
            </span>
          </div>
          <h1 className="font-display text-3xl md:text-4xl font-semibold text-ink-900 tracking-[-0.02em] leading-tight mb-5">
            {article.title}
          </h1>
          <p className="text-lg text-ink-600 leading-relaxed border-l-2 hairline pl-5">
            {article.intro}
          </p>
        </div>

        {/* Article body — the same parser the build uses for the static HTML (utils/blogFormat.ts) */}
        <div className="prose prose-slate max-w-none">
          {article.sections.map((section, i) => (
            <section key={i} className="mb-10">
              <h2 className="font-display text-xl font-semibold text-ink-900 tracking-[-0.02em] mb-4">{section.heading}</h2>
              <div className="text-ink-600 leading-relaxed space-y-4">
                {parseArticleBody(section.body).map((block, j) =>
                  block.kind === 'paragraph' ? (
                    <p key={j}>{block.text}</p>
                  ) : (
                    <div key={j} className="space-y-2">
                      {block.items.map((item, k) => (
                        <p key={k}>
                          {item.label ? <strong className="text-ink-900">{item.label}:</strong> : null}
                          {item.label && item.text ? ' ' : ''}
                          {item.text}
                        </p>
                      ))}
                    </div>
                  )
                )}
              </div>
            </section>
          ))}
        </div>

        {/* CTA box */}
        <div className="mt-12 bg-white border hairline rounded-3xl p-8 text-center shadow-sm">
          <h3 className="font-display text-2xl font-semibold text-ink-900 tracking-[-0.02em] mb-3">{article.ctaHeading}</h3>
          <p className="text-ink-600 mb-6 max-w-lg mx-auto">{article.ctaBody}</p>
          <Button size="lg" onClick={() => onNavigate('client-signup')}>
            Get Started Free
          </Button>
        </div>

        {/* More articles */}
        <div className="mt-14">
          <h3 className="font-display text-lg font-semibold text-ink-900 mb-5">More resources</h3>
          <div className="space-y-3">
            {allArticles
              .filter(a => a.slug !== article.slug)
              .slice(0, 3)
              .map(a => (
                <Link
                  key={a.slug}
                  to={`/blog/${a.slug}`}
                  className="w-full text-left flex items-start gap-4 p-4 rounded-xl bg-white border hairline hover:shadow-sm transition-all group"
                >
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-paper-100 border hairline text-ink-600 text-xs font-medium mt-0.5 flex-shrink-0">
                    {a.category}
                  </span>
                  <span className="text-ink-600 group-hover:text-ink-900 font-medium text-sm leading-snug transition-colors">
                    {a.title}
                  </span>
                  <ArrowRight className="w-4 h-4 text-ink-400 group-hover:text-ink-900 flex-shrink-0 mt-0.5 ml-auto transition-colors" />
                </Link>
              ))}
          </div>
        </div>
      </main>

      <Footer />
    </>
  );
};
