import type { Category } from '../types/notice.ts'

export const CATEGORIES: { id: Category; label: string }[] = [
  { id: 'general', label: '教务 · 综合' },
  { id: 'college', label: '书院' },
  { id: 'faculty', label: '学院' },
]
