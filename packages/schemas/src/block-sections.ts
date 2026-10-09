import { type } from 'arktype'

export const supportedSectionBlockTypes = [
  'hero',
  'features',
  'textBlock',
  'imageGallery',
  'callToAction',
  'faq',
] as const

export const sectionBlockType = type(
  "'hero' | 'features' | 'textBlock' | 'imageGallery' | 'callToAction' | 'faq'"
)

export type SectionBlockType = typeof sectionBlockType.infer

// 1. Hero Section Block
export const heroSectionBlock = type({
  id: 'string > 0',
  type: "'hero'",
  heading: 'string > 0',
  'subheading?': 'string',
  'ctaText?': 'string',
  'ctaUrl?': 'string',
  'backgroundImageUrl?': 'string',
  'alignment?': "'left' | 'center' | 'right'",
})
export type HeroSectionBlock = typeof heroSectionBlock.infer

// 2. Features Section Block
export const featureItem = type({
  title: 'string > 0',
  description: 'string',
  'icon?': 'string',
  'link?': 'string',
})
export type FeatureItem = typeof featureItem.infer

export const featuresSectionBlock = type({
  id: 'string > 0',
  type: "'features'",
  'title?': 'string',
  'subtitle?': 'string',
  items: featureItem.array(),
  'columns?': 'number >= 1',
})
export type FeaturesSectionBlock = typeof featuresSectionBlock.infer

// 3. TextBlock Section Block
export const textBlockSectionBlock = type({
  id: 'string > 0',
  type: "'textBlock'",
  'title?': 'string',
  content: 'string',
  'layout?': "'full' | 'narrow' | 'two-column'",
})
export type TextBlockSectionBlock = typeof textBlockSectionBlock.infer

// 4. ImageGallery Section Block
export const galleryImageItem = type({
  url: 'string > 0',
  'caption?': 'string',
  'alt?': 'string',
})
export type GalleryImageItem = typeof galleryImageItem.infer

export const imageGallerySectionBlock = type({
  id: 'string > 0',
  type: "'imageGallery'",
  'title?': 'string',
  images: galleryImageItem.array(),
  'layout?': "'grid' | 'carousel' | 'masonry'",
})
export type ImageGallerySectionBlock = typeof imageGallerySectionBlock.infer

// 5. CallToAction Section Block
export const callToActionSectionBlock = type({
  id: 'string > 0',
  type: "'callToAction'",
  heading: 'string > 0',
  'description?': 'string',
  buttonText: 'string > 0',
  buttonUrl: 'string > 0',
  'style?': "'primary' | 'secondary' | 'outline' | 'dark'",
})
export type CallToActionSectionBlock = typeof callToActionSectionBlock.infer

// 6. FAQ Section Block
export const faqItem = type({
  question: 'string > 0',
  answer: 'string > 0',
})
export type FaqItem = typeof faqItem.infer

export const faqSectionBlock = type({
  id: 'string > 0',
  type: "'faq'",
  'title?': 'string',
  items: faqItem.array(),
})
export type FaqSectionBlock = typeof faqSectionBlock.infer

// Polymorphic section block union
export const sectionBlock = heroSectionBlock
  .or(featuresSectionBlock)
  .or(textBlockSectionBlock)
  .or(imageGallerySectionBlock)
  .or(callToActionSectionBlock)
  .or(faqSectionBlock)

export type SectionBlock = typeof sectionBlock.infer

export const sectionBlocksList = sectionBlock.array()
export type SectionBlocksList = typeof sectionBlocksList.infer

/**
 * Creates an empty default section block instance for interactive UI editors.
 */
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

/**
 * Validates a single section block using ArkType.
 */
export function validateSectionBlock(data: unknown): {
  success: boolean
  data?: SectionBlock
  error?: string
} {
  const result = sectionBlock(data)
  if (result instanceof type.errors) {
    return { success: false, error: result.summary }
  }
  return { success: true, data: result as SectionBlock }
}

/**
 * Validates a list of section blocks using ArkType.
 */
export function validateSectionBlocks(data: unknown): {
  success: boolean
  data?: SectionBlock[]
  error?: string
} {
  const result = sectionBlocksList(data)
  if (result instanceof type.errors) {
    return { success: false, error: result.summary }
  }
  return { success: true, data: result as SectionBlock[] }
}
