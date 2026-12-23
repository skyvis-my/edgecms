// Browser entry point. Importing the validation barrel runs TypeBox's
// dynamic compiler, which is disallowed by the admin's script-src policy.
import type { SectionBlock, SectionBlockType } from './block-sections'

export type {
  CallToActionSectionBlock, FaqSectionBlock, FeaturesSectionBlock, HeroSectionBlock,
  ImageGallerySectionBlock, SectionBlock, SectionBlockType, TextBlockSectionBlock,
} from './block-sections'

export const FIELD_TYPES = [
  'text',
  'richtext',
  'markdown',
  'number',
  'boolean',
  'date',
  'media',
  'relation',
  'json',
  'array',
  'select',
  'email',
  'url',
  'slug',
  'color',
] as const

export type AllFieldType = (typeof FIELD_TYPES)[number]

export const supportedSectionBlockTypes = [
  'hero',
  'features',
  'textBlock',
  'imageGallery',
  'callToAction',
  'faq',
] as const

export function createDefaultSectionBlock(
  blockType: SectionBlockType,
  id: string = `sec_${Math.random().toString(36).substring(2, 9)}`
): SectionBlock {
  switch (blockType) {
    case 'hero':
      return {
        id,
        type: 'hero',
        heading: 'New Hero Section',
        subheading: 'Enter your compelling subheading here',
        ctaText: 'Get Started',
        ctaUrl: '#',
        alignment: 'center',
      }
    case 'features':
      return {
        id,
        type: 'features',
        title: 'Core Features',
        subtitle: 'Everything you need to scale',
        columns: 3,
        items: [
          { title: 'Lightning Fast', description: 'Runs at Cloudflare Edge with 0ms cold starts.' },
          { title: 'Type Safe', description: 'End-to-end contracts and runtime schema validation.' },
          { title: 'Autonomous AI', description: 'Self-improving content ops with strict safety gates.' },
        ],
      }
    case 'textBlock':
      return {
        id,
        type: 'textBlock',
        title: 'About This Section',
        content: 'Write your longform editorial content or story here.',
        layout: 'narrow',
      }
    case 'imageGallery':
      return {
        id,
        type: 'imageGallery',
        title: 'Gallery Highlights',
        layout: 'grid',
        images: [
          { url: 'https://images.unsplash.com/photo-1579546929518-9e396f3cc809', alt: 'Sample 1', caption: 'Vibrant Colors' },
          { url: 'https://images.unsplash.com/photo-1557683316-973673baf926', alt: 'Sample 2', caption: 'Smooth Gradient' },
        ],
      }
    case 'callToAction':
      return {
        id,
        type: 'callToAction',
        heading: 'Ready to build with EdgeCMS?',
        description: 'Start managing your edge content in minutes.',
        buttonText: 'Deploy Now',
        buttonUrl: '/docs/getting-started',
        style: 'primary',
      }
    case 'faq':
      return {
        id,
        type: 'faq',
        title: 'Frequently Asked Questions',
        items: [
          { question: 'What is EdgeCMS?', answer: 'EdgeCMS is a modern content management system architected for edge runtimes.' },
          { question: 'Does it support live preview?', answer: 'Yes! Instant split-pane streaming preview with zero database persistence overhead.' },
        ],
      }
  }
}

export * from './editor-fields'
