/**
 * Single source of truth for public-site copy (S5 shell/app unification).
 *
 * Both renderers import this module:
 * - the mounted React app (PublicPages, LegalPages, Layout, NotFoundPage)
 * - the static shell generator (scripts/generate-public-pages.mjs), which
 *   produces the HTML crawlers and no-JS visitors see.
 *
 * Copy lives here exactly once, so the shell and the app cannot drift.
 * Change wording here and both change together. Plan names, prices and
 * inclusions live here too: src/services/billing-plans.ts re-exports them
 * as PLANS, so the price a visitor sees in either renderer is the price
 * the checkout function charges.
 *
 * Rich text (legal pages) is arrays of segments: a plain string, or
 * { text, href } for a link, { strong } / { code } for inline emphasis.
 * Each renderer maps segments to its own markup and escapes as needed.
 */

export const publicContent = {
  chrome: {
    brand: 'OTTIMO',
    cta: { label: 'Start with your website', href: '/start' },
    primaryNav: [
      ['/services', 'Verification'],
      ['/methodology', 'Methodology'],
      ['/pricing', 'Pricing'],
      ['/contact', 'Contact'],
      ['/signin', 'Sign in'],
    ],
    footerLinks: [
      ['/services', 'Verification'],
      ['/methodology', 'Methodology'],
      ['/pricing', 'Pricing'],
      ['/terms', 'Terms'],
      ['/privacy', 'Privacy'],
      ['/contact', 'Contact'],
    ],
    footerLines: [
      'Ottimo Performance Verification — for agencies.',
      'Performance, search, accessibility, AI readiness and technical quality — connected by evidence.',
    ],
  },

  coverage: [
    { title: 'Performance', body: 'Find the weight, rendering work and delay slowing your client\'s site — and which resources are responsible, where the evidence supports it.', status: 'Live audit' },
    { title: 'Search visibility', body: 'Check that your client\'s important pages can be discovered, understood and represented accurately by search systems.', status: 'Live audit' },
    { title: 'Accessibility', body: 'Identify barriers across keyboard use, structure, content and assistive technology — observations with evidence, not a compliance certificate.', status: 'Live audit' },
    { title: 'Technical quality', body: 'Surface the crawl, security, resource and implementation signals that can quietly undermine the site.', status: 'Live audit' },
    { title: 'AI readiness', body: 'Check whether what your client offers, and their policies, are stated clearly enough for AI systems to understand and cite accurately.', status: 'Live audit' },
  ],

  plannedCoverage: {
    title: 'Experience',
    label: 'Planned — not measured yet',
    body: 'Experience — navigation, content hierarchy, forms and the moments where visitors need to act — is part of the product direction. It is not measured in live audits yet, and it never contributes to a score. When it ships, it will be labelled like everything else: measured, inferred, or unavailable.',
  },

  pageCta: {
    eyebrow: 'Start with your website',
    heading: 'See what Ottimo can actually find.',
    body: 'Bring a client website, review the audit scope and decide what to investigate before anything runs.',
  },

  home: {
    metaTitle: 'Prove the work worked. Performance verification for agencies.',
    description: 'Ottimo Performance Verification is a done-for-you service for small agencies: baseline audits of client sites, prioritised fixes, and re-audit proof of what changed.',
    eyebrow: 'Ottimo Performance Verification — for agencies',
    headingLead: 'Prove the work worked.',
    headingEmphasis: 'For your clients, with evidence.',
    heroKicker: 'Live audits: performance · search · accessibility · AI readiness · technical quality',
    heroCopy: 'Ottimo is a done-for-you verification service for small agencies. We audit your client\'s site in a real browser, prioritise what to fix, then a re-audit after the work, within your audit allowance, can show the client what actually changed — performance, search, accessibility, AI readiness and technical quality, with measured, inferred and unavailable kept distinct.',
    secondaryCta: { label: 'See how verification works →', href: '#method' },
    ethos: ['Baseline the site.', 'Prioritise the fixes.', 'You do the work.', 'Verify the change.'],
    preview: {
      eyebrow: 'Illustrative finding',
      status: 'Measured',
      domain: 'Performance · Home page',
      title: 'Largest content element loads late.',
      body: 'The main page content is waiting on a resource that can be reduced or deferred.',
      evidenceLabel: 'Evidence',
      evidenceValue: 'Observed resource',
      evidenceSupport: 'Support: page + resource timing',
      actionLabel: 'Next action',
      action: 'Inspect the blocking resource →',
      note: 'Findings are labelled as measured, inferred or unavailable. Unavailable is a valid result.',
      linkLabel: 'See how Ottimo explains findings →',
      linkHref: '/methodology',
    },
    trust: [
      { title: 'Evidence-led', body: 'Observed, inferred and unavailable stay distinct.' },
      { title: 'Client-ready', body: 'A report you can hand to your client, not a score you have to explain away.' },
      { title: 'Independent', body: 'Delivered by Ottimo, under Ottimo\'s name.' },
      { title: 'Verified, not assumed', body: 'Re-audit after the work and show what actually changed.' },
    ],
    education: {
      eyebrow: 'The problem with a single score',
      heading: 'Your client has seen a score. They still don\'t know what to fix.',
      body: 'Free tools give your client a number that disagrees with the next tool\'s number. Ottimo connects performance, search, accessibility, AI readiness and technical quality into one evidence base, so the conversation is about what to fix first — and, after the work, what changed.',
      steps: [
        { title: 'Baseline', body: 'Audit the client\'s site as it stands, and record what can actually be observed.' },
        { title: 'Prioritise', body: 'Connect evidence to impact and effort, so your developers work on the right thing first.' },
        { title: 'Verify', body: 'Re-audit after the work and report, finding by finding, what is verified, what remains, and what could not be confirmed.' },
      ],
    },
    method: {
      eyebrow: 'Baseline → Prioritise → Fix → Verify',
      heading: 'A verification loop, not another audit score.',
      body: 'You do the client work. Ottimo establishes the baseline, prioritises the findings, and verifies the result — so improvement is demonstrated to the client, not asserted.',
      steps: [
        { title: 'Baseline', body: 'Audit the client\'s site in a real browser and record the evidence.' },
        { title: 'Prioritise', body: 'Order the findings by impact, effort and confidence, with the evidence underneath.' },
        { title: 'Your fix', body: 'Your agency implements the work, in your own workflow.' },
        { title: 'Verify', body: 'Re-audit under comparable conditions and report what changed, finding by finding.' },
      ],
    },
    coverageSection: {
      eyebrow: 'What we verify',
      heading: 'Five lenses, measured on every audit.',
      body: 'Every verification audits your client\'s site across these five areas, in a real browser, with the evidence underneath each finding. If a lens cannot be measured on a page, the report says so — it never fills the gap with a number.',
    },
    output: {
      eyebrow: 'What you receive',
      heading: 'A report you can hand to your client — with the evidence underneath.',
      body: 'Written so the client gets a clear answer and your developers get the detail: what was observed, why it matters, what to do next, and how it will be checked.',
      items: [
        { title: 'Summary for the client', body: 'The most important observations first, including what is measured, inferred and unavailable.' },
        { title: 'Priority findings', body: 'Which issues deserve attention and why, in order.' },
        { title: 'Evidence', body: 'Pages, resources and signals behind each finding, where evidence is available.' },
        { title: 'Verification', body: 'After the work, a re-audit within your audit allowance can state what changed and what could not be confirmed.' },
      ],
    },
    principles: {
      eyebrow: 'The Ottimo standard',
      heading: 'We would rather say “unknown” than give you a made-up number.',
      items: [
        { title: 'Independent', body: 'Ottimo has nothing to sell your client but the evidence. The report is delivered under Ottimo\'s name.' },
        { title: 'Honest about limits', body: 'Coverage, unavailable evidence and unverified findings are stated in the report, not hidden.' },
        { title: 'Clear', body: 'Every important finding explains what happened, why it matters and what can be done.' },
        { title: 'Useful', body: 'Findings lead to work your agency can do, then to proof it worked.' },
      ],
    },
    faq: {
      eyebrow: 'Frequently asked',
      heading: 'Useful answers before you start.',
      items: [
        { question: 'Who is Ottimo for?', answer: 'Small agencies with clients of their own — including Shopify agencies. Ottimo verifies your clients\' sites; you keep the client relationship and do the implementation work.' },
        { question: 'Does Ottimo need access to my client\'s website?', answer: 'The audit is designed around publicly accessible website evidence, so no admin access is needed to establish a baseline. Ottimo should only request additional access when a later step genuinely requires it.' },
        { question: 'Will Ottimo give me a single website score?', answer: 'The primary experience is evidence and prioritisation, not an opaque score. Where a score is useful, its methodology and evidence should be explainable.' },
        { question: 'Can an audit prove my rankings or conversions will improve?', answer: 'No. Technical observations can identify conditions worth addressing, but they do not by themselves prove future rankings, traffic, conversions or revenue.' },
        { question: 'What happens when Ottimo cannot measure something?', answer: 'It should say so. Unavailable evidence is a valid result and is preferable to presenting an invented number as fact.' },
        { question: 'Is monitoring automated?', answer: 'Not yet. Where monitoring is included (Partner), regular re-audits and checks are done by a person, hands-on, because scheduled audits are not built yet. We would rather say that plainly than sell a scheduler we do not have.' },
      ],
    },
  },

  services: {
    eyebrow: 'Ottimo Performance Verification',
    metaTitle: 'Verification',
    heading: 'Independent verification for your clients\' sites.',
    intro: 'A regular, done-for-you service for small agencies: we baseline your client\'s site, prioritise the fixes, and support verifying the result after your work, within your audit allowance. Live audits measure performance, search visibility, accessibility, AI readiness and technical quality; experience is planned and is not included in live results yet.',
    coverageSection: {
      eyebrow: 'What we verify',
      heading: 'Five lenses, measured on every audit.',
      body: 'The same five lenses on every client site, so baselines and re-audits are comparable — performance, search visibility, accessibility, technical quality and AI readiness, each finding with its evidence underneath.',
    },
    flow: {
      eyebrow: 'How verification works',
      heading: 'Baseline, prioritise, fix, verify.',
      steps: [
        { title: 'Baseline', body: 'Audit the client\'s site in a real browser and record the evidence.' },
        { title: 'Prioritise', body: 'Order the findings by impact, effort and confidence, with the evidence underneath.' },
        { title: 'Your fix', body: 'Your agency implements the work, in your own workflow.' },
        { title: 'Verify', body: 'Re-audit under comparable conditions and report what changed, finding by finding.' },
      ],
    },
    output: {
      eyebrow: 'What you receive',
      heading: 'A report that gives your client the answer and your developers the evidence.',
      body: 'Ottimo starts with a clear summary for the client, then lets your developers move into findings, evidence, affected pages, technical context and verification.',
      items: ['Summary for the client', 'Priority findings', 'Evidence and confidence', 'Verification after the work'],
    },
  },

  methodology: {
    eyebrow: 'Methodology',
    metaTitle: 'Methodology',
    heading: 'Measure first. Explain clearly. Improve progressively.',
    intro: 'Ottimo follows an evidence loop: discover what exists, understand what matters, prioritise the useful next action and verify what changed. That loop is what an agency is buying: proof, not a score.',
    evidence: {
      eyebrow: 'The evidence model',
      heading: 'Ottimo tells you what it knows — and what it does not.',
      body: 'A trustworthy audit does not fill every empty space with a number. Evidence has a state, and the state stays visible.',
      items: [
        { label: 'Measured', title: 'Directly observed.', body: 'The audit collected or calculated evidence that supports the statement.' },
        { label: 'Inferred', title: 'Derived from evidence.', body: 'The conclusion is useful, but Ottimo makes clear that it is an interpretation rather than a direct measurement.' },
        { label: 'Unavailable', title: 'Not safely observable.', body: 'The evidence could not be obtained or retained, so Ottimo does not pretend that absence is a zero.' },
      ],
    },
    loop: {
      eyebrow: 'The improvement loop',
      heading: 'Every finding should lead somewhere.',
      steps: [
        { title: 'Discover', body: 'Capture what exists and what can actually be observed.' },
        { title: 'Understand', body: 'Explain why a finding matters and trace it back to its evidence.' },
        { title: 'Prioritise', body: 'Choose the next useful action using impact, effort, dependencies and confidence.' },
        { title: 'Verify', body: 'Re-audit under comparable conditions and report what changed, finding by finding.' },
      ],
    },
    finding: {
      eyebrow: 'A useful finding',
      heading: 'What should an Ottimo conclusion contain?',
      items: [
        { title: 'What was observed?', body: 'State the concrete signal rather than starting with a recommendation.' },
        { title: 'Why does it matter?', body: 'Explain the relevance without claiming an outcome the evidence cannot prove.' },
        { title: 'What should happen next?', body: 'Turn the supported finding into a practical investigation or implementation step.' },
        { title: 'How can it be verified?', body: 'Define the evidence that should change when the work is complete.' },
      ],
    },
    trust: {
      eyebrow: 'The Ottimo standard',
      heading: 'We would rather say “unknown” than give you a made-up number.',
      body: 'That principle applies to measurements, rankings, traffic, conversions, user behaviour and any other conclusion the audit cannot support.',
    },
  },

  pricing: {
    eyebrow: 'Pricing',
    metaTitle: 'Pricing',
    heading: 'Start free. Bring a client site for a human-led audit.',
    intro: 'The free hosted experience lets you explore one site, up to three pages per audit. Paid services add a VPS-hosted audit engine, evidence gathering, and human-agent review and UI/UX testing.',
    section: {
      eyebrow: 'How to start',
      heading: 'Evidence first, with a person reviewing the result.',
      body: 'The £200 pilot is a one-time service for one website. The £500 monthly service covers up to three sites. Both include human-agent UI and UX testing. Code fixes are delivered as a reviewed patch or pull request for your approval.',
    },
    expectations: {
      eyebrow: 'Whatever the stage',
      heading: 'The evidence model does not change.',
      items: [
        'Observed evidence stays distinguishable from inference.',
        'Unavailable evidence stays unavailable.',
        'Recommendations remain connected to findings.',
        'Improvement is verified rather than assumed.',
      ],
    },
    status: {
      eyebrow: 'Human-led service',
      heading: 'A human agent reviews every paid report.',
      body: 'Paid audit requests will be processed by the Ottimo audit engine on a dedicated machine, then reviewed by a human agent. For areas requiring authentication, the human agent coordinates access directly with the customer. Ongoing work may include AI agent support as those capabilities become available; AI-assisted delivery is not currently offered.',
    },
  },

  plans: [
    {
      id: 'free',
      name: 'Free',
      priceUsdMonthly: 0,
      priceGbp: 0,
      billingLabel: 'Free',
      tagline: 'Explore the hosted demo experience.',
      inclusions: [
        '1 website at a time; remove it to add another',
        'Up to 3 pages per audit',
        'Open access with capacity subject to current Netlify RAM',
      ],
    },
    {
      id: 'improve',
      name: 'Audit pilot',
      priceUsdMonthly: 0,
      priceGbp: 200,
      billingLabel: '£200 one-time',
      tagline: 'One website, audited and reviewed.',
      inclusions: [
        'One website, processed on the VPS-hosted Ottimo audit engine',
        'Up to 9 pages in the audit run',
        'Report typically delivered within a few hours',
        'Evidence-based report reviewed by a human agent',
        'Human-agent UI and UX testing',
        'Evidence-based code improvements delivered as a reviewed patch or PR within a week',
      ],
    },
    {
      id: 'partner',
      name: 'Ongoing service',
      priceUsdMonthly: 0,
      priceGbp: 500,
      billingLabel: '£500 per month',
      tagline: 'Ongoing improvement across up to three sites.',
      inclusions: [
        'Up to 3 websites',
        'Up to 9 pages per paid audit',
        'Ongoing human-led analysis and improvement work',
        'Scope and cadence agreed directly with the customer',
        'Human-agent UI and UX testing in paid reports',
        'Fixing and refactoring delivered as reviewed patches or PRs for your approval',
      ],
    },
  ],

  legal: {
    lastUpdated: '8 December 2026',
    terms: {
      eyebrow: 'Terms of service',
      metaTitle: 'Terms of service',
      description: 'The terms for using Ottimo: accounts, acceptable use, what audits do and do not promise, and how to end your account.',
      heading: 'The terms for using Ottimo.',
      intro: 'Plain-language terms for the audit service. If anything here conflicts with what the product actually does, the product is right and these terms need fixing — tell us.',
      sections: [
        { title: '1. What Ottimo is', paragraphs: [
          ['Ottimo is a website audit service. You give it a publicly accessible website, it measures performance, search visibility, accessibility, AI readiness and technical quality in a live audit, and it explains what it found, with the evidence underneath.'],
          ['Experience is part of the product direction but is not included in live audit results yet.'],
        ] },
        { title: '2. Your account', paragraphs: [
          ['You sign in with your email address. There is no password: we send a sign-in link to your address, and that link signs you in. Keep access to that address — anyone who can read its email can sign in as you.'],
          ['You are responsible for what happens on your account. If you think someone else has access to it, change your email address from your ', { text: 'account page', href: '/app/account' }, ' or ', { text: 'contact support', href: '/contact' }, '.'],
        ] },
        { title: '3. Using Ottimo', paragraphs: [
          ['Only audit websites you have the right to audit. Do not use Ottimo to attack, probe or harm other systems, or to collect information about people without a lawful reason.'],
          ['Ottimo analyses publicly accessible website evidence. Do not submit credentials, private URLs or anything you do not have the right to share.'],
        ] },
        { title: '4. What audits do and do not promise', paragraphs: [
          ['An audit is a measurement, not a guarantee. It can identify conditions worth addressing, but it does not promise that rankings, traffic, conversions or revenue will improve.'],
          ['Findings are evidence and explanation, not professional, legal or accessibility-compliance advice. Where a measurement cannot be made, Ottimo says so instead of inventing a number.'],
        ] },
        { title: '5. Availability and changes', paragraphs: [
          ['Ottimo is in active development. Features may change, and the service may be unavailable at times without notice. The paid audit pilot costs £200 once. Ongoing service costs £500 per month for up to three websites, as listed on the ', { text: 'Pricing page', href: '/pricing' }, '. You can cancel monthly service from your ', { text: 'account page', href: '/app/account' }, ', and service stays active until the end of the current billing period.'],
          ['These terms may change. When they do, this page is updated with a new date, and continued use of Ottimo after a change means you accept the updated terms.'],
        ] },
        { title: '6. Your data', paragraphs: [
          ['What we collect and why is described in the ', { text: 'Privacy notice', href: '/privacy' }, '. You can export your data and delete your account at any time from your ', { text: 'account page', href: '/app/account' }, '.'],
        ] },
        { title: '7. Ending your account', paragraphs: [
          ['You can delete your account from your ', { text: 'account page', href: '/app/account' }, '. Deletion removes your account, your workspace, its websites and its audits, and it cannot be undone — export your data first if you want to keep it.'],
        ] },
        { title: '8. Contact', paragraphs: [
          ['Questions about these terms: see the ', { text: 'contact page', href: '/contact' }, '.'],
        ] },
      ],
    },
    privacy: {
      eyebrow: 'Privacy notice',
      metaTitle: 'Privacy notice',
      description: 'What Ottimo collects, why, where it is stored, how long it is kept, and how to export or delete it.',
      heading: 'What we collect, and why.',
      intro: 'Ottimo collects the minimum it needs to sign you in and audit your websites. It does not track you, sell your data, or show advertising.',
      sections: [
        { title: 'What we collect', paragraphs: [
          [{ strong: 'Your email address' }, ' — to create your account, send sign-in links, and confirm an email change.'],
          [{ strong: 'Contact messages' }, ' — if you write to us through the contact form: your name if you give one, your email address, and your message.'],
          [{ strong: 'Website addresses you submit' }, ' — the sites you ask Ottimo to audit.'],
          [{ strong: 'Audit results' }, ' — the pages, resources, timings and findings the audit observes, and the actions you plan from them.'],
          [{ strong: 'Workspace and account records' }, ' — the workspace your websites and audits belong to, and your account role.'],
          [{ strong: 'What we do not collect:' }, ' no analytics, no tracking cookies, no advertising identifiers, and no information about how you use other websites.'],
        ] },
        { title: 'Why we collect it', paragraphs: [
          ['Only to run the service: to sign you in, to audit the websites you submit, and to keep your workspace and its history available to you. We do not use your data for advertising, and we do not sell it.'],
        ] },
        { title: 'Where it is stored', paragraphs: [
          ['Your account and audit data is stored with Supabase in the EU (eu-west-1). The site itself is hosted on Netlify. Those providers process your data only to run Ottimo; they do not receive it for any other purpose.'],
        ] },
        { title: 'Cookies', paragraphs: [
          ['Ottimo uses one cookie: ', { code: 'ottimo_auth' }, ', an HttpOnly session cookie that keeps you signed in. It is not used for tracking, and there are no marketing cookies.'],
        ] },
        { title: 'How long we keep it', paragraphs: [
          ['Until you delete your account. Deleting your account removes your workspace, its websites, its audits and the account itself. There is no separate retention period after deletion.'],
          ['Contact messages are kept only as long as needed to answer them, and deleted on request — write to us through the contact form to ask.'],
        ] },
        { title: 'Your choices', paragraphs: [
          ['Export your data or delete your account at any time from your ', { text: 'account page', href: '/app/account' }, '. For anything else — a question about your data, or a correction — ', { text: 'contact support', href: '/contact' }, '.'],
        ] },
      ],
    },
    contact: {
      eyebrow: 'Contact',
      metaTitle: 'Contact',
      description: 'How to get help with Ottimo: send us a message, or use the self-service account page.',
      heading: 'Get help.',
      intro: 'Tell us what happened and we will get back to you at the address you give.',
      form: {
        sectionTitle: 'Send us a message',
        nameLabel: 'Your name',
        namePlaceholder: 'Ada Lovelace',
        emailLabel: 'Your email address',
        emailPlaceholder: 'you@example.com',
        messageLabel: 'What happened',
        messagePlaceholder: 'Tell us what happened, and — if it is about an audit — the website address involved.',
        button: 'Send message',
        sending: 'Sending…',
        sent: 'Thanks — your message is with us. We will get back to you at the address you gave.',
        sentNote: ['Most account tasks are self-service on your ', { text: 'account page', href: '/app/account' }, ' — change your email address, export your data, or delete your account there.'],
      },
      sections: [
        { title: 'Before you write', paragraphs: [
          [{ strong: 'Account, data or deletion:' }, ' most of it is self-service on your ', { text: 'account page', href: '/app/account' }, ' — change your email address, export your data, or delete your account there.'],
          [{ strong: 'Sign-in problems:' }, ' sign-in links last one hour and can only be used once; request a new link from the ', { text: 'sign-in page', href: '/signin' }, '.'],
        ] },
        { title: 'What Ottimo does', paragraphs: [
          ['The ', { text: 'methodology', href: '/methodology' }, ' explains how audits work, and the ', { text: 'terms', href: '/terms' }, ' and ', { text: 'privacy notice', href: '/privacy' }, ' cover accounts and data.'],
        ] },
      ],
    },
  },

  notFound: {
    eyebrow: 'Page not found',
    metaTitle: 'Page not found',
    description: 'This page does not exist. The address may have changed, or the link may be mistyped.',
    heading: "This page doesn't exist.",
    cardEyebrow: 'Nothing here',
    cardHeading: "We couldn't find that page.",
    cardBody: 'Try the homepage, look at the plans, or contact us if you need help finding something.',
    links: [
      { href: '/', label: 'Back to the homepage' },
      { href: '/contact', label: 'Contact us' },
      { href: '/pricing', label: 'See pricing' },
    ],
  },
}
