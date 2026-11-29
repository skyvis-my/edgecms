import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function sleep(ms = 1000) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const MAX_VISIBLE_PAGES = 5

function pageRange(start: number, end: number) {
  const pages: number[] = []
  for (let i = start; i <= end; i++) {
    pages.push(i)
  }
  return pages
}

function leadingPages(totalPages: number) {
  return [1, ...pageRange(2, 4), '...', totalPages]
}

function trailingPages(totalPages: number) {
  return [1, '...', ...pageRange(totalPages - 3, totalPages)]
}

function windowedPages(currentPage: number, totalPages: number) {
  return [1, '...', ...pageRange(currentPage - 1, currentPage + 1), '...', totalPages]
}

export function getPageNumbers(currentPage: number, totalPages: number): (string | number)[] {
  if (totalPages <= MAX_VISIBLE_PAGES) {
    return pageRange(1, totalPages)
  }
  if (currentPage <= 3) {
    return leadingPages(totalPages)
  }
  if (currentPage >= totalPages - 2) {
    return trailingPages(totalPages)
  }
  return windowedPages(currentPage, totalPages)
}
