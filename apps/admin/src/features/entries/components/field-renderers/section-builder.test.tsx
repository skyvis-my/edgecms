import { describe, expect, it, vi } from 'bun:test'
import { fireEvent, render, screen } from '@testing-library/react'
import { SectionBuilder } from './section-builder'
import type { SectionBlock } from '@edgecms/schemas'

describe('SectionBuilder Field Renderer', () => {
  const defaultField = {
    name: 'sections',
    type: 'sections',
    required: false,
    localizable: false,
  }

  it('renders empty placeholder when no sections exist', () => {
    render(
      <SectionBuilder
        fieldId='sections-id'
        name='sections'
        currentValue={[]}
        onChange={() => {}}
        errorId='sections-err'
        field={defaultField}
      />
    )

    expect(screen.getByTestId('section-builder-empty')).toBeDefined()
    expect(screen.getByText('No section blocks added yet')).toBeDefined()
  })

  it('renders existing section blocks with their headings and badges', () => {
    const initialBlocks: SectionBlock[] = [
      {
        id: 'hero-1',
        type: 'hero',
        heading: 'Edge Native CMS',
        subheading: 'Run anywhere',
        alignment: 'center',
      },
      {
        id: 'faq-1',
        type: 'faq',
        title: 'Common Questions',
        items: [{ question: 'How fast?', answer: '0ms cold starts' }],
      },
    ]

    render(
      <SectionBuilder
        fieldId='sections-id'
        name='sections'
        currentValue={initialBlocks}
        onChange={() => {}}
        errorId='sections-err'
        field={defaultField}
      />
    )

    expect(screen.getByText('Edge Native CMS')).toBeDefined()
    expect(screen.getByText('Common Questions')).toBeDefined()
    expect(screen.getByText('2 sections configured')).toBeDefined()
  })

  it('calls onChange with a newly added section block when button is clicked', () => {
    const onChange = vi.fn()

    render(
      <SectionBuilder
        fieldId='sections-id'
        name='sections'
        currentValue={[]}
        onChange={onChange}
        errorId='sections-err'
        field={defaultField}
      />
    )

    const addHeroBtn = screen.getByTestId('add-section-hero')
    fireEvent.click(addHeroBtn)

    expect(onChange).toHaveBeenCalledTimes(1)
    const [newBlocks] = onChange.mock.calls[0] as [SectionBlock[]]
    expect(newBlocks).toHaveLength(1)
    expect(newBlocks[0]!.type).toBe('hero')
    expect((newBlocks[0] as { heading: string }).heading).toBe('New Hero Section')
  })

  it('removes a section block when delete button is clicked', () => {
    const onChange = vi.fn()
    const initialBlocks: SectionBlock[] = [
      { id: 'b1', type: 'hero', heading: 'Block 1', alignment: 'center' },
      { id: 'b2', type: 'textBlock', title: 'Block 2', content: 'Text', layout: 'narrow' },
    ]

    render(
      <SectionBuilder
        fieldId='sections-id'
        name='sections'
        currentValue={initialBlocks}
        onChange={onChange}
        errorId='sections-err'
        field={defaultField}
      />
    )

    const deleteButtons = screen.getAllByLabelText('Delete section')
    expect(deleteButtons).toHaveLength(2)

    fireEvent.click(deleteButtons[0]!)
    expect(onChange).toHaveBeenCalledTimes(1)
    const [updatedBlocks] = onChange.mock.calls[0] as [SectionBlock[]]
    expect(updatedBlocks).toHaveLength(1)
    expect(updatedBlocks[0]!.id).toBe('b2')
  })

  it('reorders blocks up and down', () => {
    const onChange = vi.fn()
    const initialBlocks: SectionBlock[] = [
      { id: 'b1', type: 'hero', heading: 'First', alignment: 'center' },
      { id: 'b2', type: 'textBlock', title: 'Second', content: 'Text', layout: 'narrow' },
    ]

    render(
      <SectionBuilder
        fieldId='sections-id'
        name='sections'
        currentValue={initialBlocks}
        onChange={onChange}
        errorId='sections-err'
        field={defaultField}
      />
    )

    // Move first block down
    const moveDownButtons = screen.getAllByLabelText('Move section down')
    fireEvent.click(moveDownButtons[0]!)

    expect(onChange).toHaveBeenCalledTimes(1)
    const [reordered] = onChange.mock.calls[0] as [SectionBlock[]]
    expect(reordered[0]!.id).toBe('b2')
    expect(reordered[1]!.id).toBe('b1')
  })

  it('duplicates an existing block', () => {
    const onChange = vi.fn()
    const initialBlocks: SectionBlock[] = [
      { id: 'b1', type: 'callToAction', heading: 'CTA 1', buttonText: 'Click', buttonUrl: '/go' },
    ]

    render(
      <SectionBuilder
        fieldId='sections-id'
        name='sections'
        currentValue={initialBlocks}
        onChange={onChange}
        errorId='sections-err'
        field={defaultField}
      />
    )

    const dupButton = screen.getByLabelText('Duplicate section')
    fireEvent.click(dupButton)

    expect(onChange).toHaveBeenCalledTimes(1)
    const [dupBlocks] = onChange.mock.calls[0] as [SectionBlock[]]
    expect(dupBlocks).toHaveLength(2)
    expect(dupBlocks[0]!.id).toBe('b1')
    expect(dupBlocks[1]!.id).not.toBe('b1')
    expect((dupBlocks[1] as { heading: string }).heading).toBe('CTA 1')
  })

  it('updates field content on input change inside expanded block', () => {
    const onChange = vi.fn()
    const initialBlocks: SectionBlock[] = [
      { id: 'b1', type: 'hero', heading: 'Old Headline', alignment: 'center' },
    ]

    render(
      <SectionBuilder
        fieldId='sections-id'
        name='sections'
        currentValue={initialBlocks}
        onChange={onChange}
        errorId='sections-err'
        field={defaultField}
      />
    )

    const headingInput = screen.getByPlaceholderText('Hero main headline')
    fireEvent.change(headingInput, { target: { value: 'New Headline' } })

    expect(onChange).toHaveBeenCalledTimes(1)
    const [updated] = onChange.mock.calls[0] as [SectionBlock[]]
    expect((updated[0] as { heading: string }).heading).toBe('New Headline')
  })
})
