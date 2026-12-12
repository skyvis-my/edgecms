import { Type, createSchema } from './typebox'

export { supportedSectionBlockTypes } from './editor'

export const sectionBlockType = createSchema(
  Type.Union([
    Type.Literal('hero'),
    Type.Literal('features'),
    Type.Literal('textBlock'),
    Type.Literal('imageGallery'),
    Type.Literal('callToAction'),
    Type.Literal('faq'),
  ])
)

export type SectionBlockType = typeof sectionBlockType.infer

// 1. Hero Section Block
export const heroSectionBlock = createSchema(
  Type.Object({
    id: Type.String({ minLength: 1 }),
    type: Type.Literal('hero'),
    heading: Type.String({ minLength: 1 }),
    subheading: Type.Optional(Type.String()),
    ctaText: Type.Optional(Type.String()),
    ctaUrl: Type.Optional(Type.String()),
    backgroundImageUrl: Type.Optional(Type.String()),
    alignment: Type.Optional(
      Type.Union([Type.Literal('left'), Type.Literal('center'), Type.Literal('right')])
    ),
  })
)
export type HeroSectionBlock = typeof heroSectionBlock.infer

// 2. Features Section Block
export const featureItem = createSchema(
  Type.Object({
    title: Type.String({ minLength: 1 }),
    description: Type.String(),
    icon: Type.Optional(Type.String()),
    link: Type.Optional(Type.String()),
  })
)
export type FeatureItem = typeof featureItem.infer

export const featuresSectionBlock = createSchema(
  Type.Object({
    id: Type.String({ minLength: 1 }),
    type: Type.Literal('features'),
    title: Type.Optional(Type.String()),
    subtitle: Type.Optional(Type.String()),
    items: Type.Array(featureItem),
    columns: Type.Optional(Type.Integer({ minimum: 1 })),
  })
)
export type FeaturesSectionBlock = typeof featuresSectionBlock.infer

// 3. TextBlock Section Block
export const textBlockSectionBlock = createSchema(
  Type.Object({
    id: Type.String({ minLength: 1 }),
    type: Type.Literal('textBlock'),
    title: Type.Optional(Type.String()),
    content: Type.String(),
    layout: Type.Optional(
      Type.Union([Type.Literal('full'), Type.Literal('narrow'), Type.Literal('two-column')])
    ),
  })
)
export type TextBlockSectionBlock = typeof textBlockSectionBlock.infer

// 4. ImageGallery Section Block
export const galleryImageItem = createSchema(
  Type.Object({
    url: Type.String({ minLength: 1 }),
    caption: Type.Optional(Type.String()),
    alt: Type.Optional(Type.String()),
  })
)
export type GalleryImageItem = typeof galleryImageItem.infer

export const imageGallerySectionBlock = createSchema(
  Type.Object({
    id: Type.String({ minLength: 1 }),
    type: Type.Literal('imageGallery'),
    title: Type.Optional(Type.String()),
    images: Type.Array(galleryImageItem),
    layout: Type.Optional(
      Type.Union([Type.Literal('grid'), Type.Literal('carousel'), Type.Literal('masonry')])
    ),
  })
)
export type ImageGallerySectionBlock = typeof imageGallerySectionBlock.infer

// 5. CallToAction Section Block
export const callToActionSectionBlock = createSchema(
  Type.Object({
    id: Type.String({ minLength: 1 }),
    type: Type.Literal('callToAction'),
    heading: Type.String({ minLength: 1 }),
    description: Type.Optional(Type.String()),
    buttonText: Type.String({ minLength: 1 }),
    buttonUrl: Type.String({ minLength: 1 }),
    style: Type.Optional(
      Type.Union([
        Type.Literal('primary'),
        Type.Literal('secondary'),
        Type.Literal('outline'),
        Type.Literal('dark'),
      ])
    ),
  })
)
export type CallToActionSectionBlock = typeof callToActionSectionBlock.infer

// 6. FAQ Section Block
export const faqItem = createSchema(
  Type.Object({
    question: Type.String({ minLength: 1 }),
    answer: Type.String({ minLength: 1 }),
  })
)
export type FaqItem = typeof faqItem.infer

export const faqSectionBlock = createSchema(
  Type.Object({
    id: Type.String({ minLength: 1 }),
    type: Type.Literal('faq'),
    title: Type.Optional(Type.String()),
    items: Type.Array(faqItem),
  })
)
export type FaqSectionBlock = typeof faqSectionBlock.infer

// Polymorphic section block union
export const sectionBlock = createSchema(
  Type.Union([
    heroSectionBlock,
    featuresSectionBlock,
    textBlockSectionBlock,
    imageGallerySectionBlock,
    callToActionSectionBlock,
    faqSectionBlock,
  ])
)

export type SectionBlock = typeof sectionBlock.infer

export const sectionBlocksList = createSchema(Type.Array(sectionBlock))
export type SectionBlocksList = typeof sectionBlocksList.infer

/**
 * Creates an empty default section block instance for interactive UI editors.
 */
export { createDefaultSectionBlock } from './editor'

/**
 * Validates a single section block using TypeBox.
 */
export function validateSectionBlock(data: unknown): {
  success: boolean
  data?: SectionBlock
  error?: string
} {
  const result = sectionBlock(data)
  if ('issues' in result) {
    return { success: false, error: result.issues.map((i: any) => i.message).join('; ') }
  }
  return { success: true, data: result as SectionBlock }
}

/**
 * Validates a list of section blocks using TypeBox.
 */
export function validateSectionBlocks(data: unknown): {
  success: boolean
  data?: SectionBlock[]
  error?: string
} {
  const result = sectionBlocksList(data)
  if ('issues' in result) {
    return { success: false, error: result.issues.map((i: any) => i.message).join('; ') }
  }
  return { success: true, data: result as SectionBlock[] }
}
