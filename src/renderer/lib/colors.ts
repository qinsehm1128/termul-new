import type { ProjectColor } from '@/types/project'

export const projectColors: Record<
  ProjectColor,
  { bg: string; text: string; border: string; borderMuted: string }
> = {
  blue: {
    bg: 'bg-project-blue',
    text: 'text-project-blue',
    border: 'border-project-blue',
    borderMuted: 'border-project-blue/40'
  },
  purple: {
    bg: 'bg-project-purple',
    text: 'text-project-purple',
    border: 'border-project-purple',
    borderMuted: 'border-project-purple/40'
  },
  green: {
    bg: 'bg-project-green',
    text: 'text-project-green',
    border: 'border-project-green',
    borderMuted: 'border-project-green/40'
  },
  yellow: {
    bg: 'bg-project-yellow',
    text: 'text-project-yellow',
    border: 'border-project-yellow',
    borderMuted: 'border-project-yellow/40'
  },
  red: {
    bg: 'bg-project-red',
    text: 'text-project-red',
    border: 'border-project-red',
    borderMuted: 'border-project-red/40'
  },
  cyan: {
    bg: 'bg-project-cyan',
    text: 'text-project-cyan',
    border: 'border-project-cyan',
    borderMuted: 'border-project-cyan/40'
  },
  pink: {
    bg: 'bg-project-pink',
    text: 'text-project-pink',
    border: 'border-project-pink',
    borderMuted: 'border-project-pink/40'
  },
  orange: {
    bg: 'bg-project-orange',
    text: 'text-project-orange',
    border: 'border-project-orange',
    borderMuted: 'border-project-orange/40'
  },
  gray: {
    bg: 'bg-muted-foreground',
    text: 'text-muted-foreground',
    border: 'border-muted-foreground',
    borderMuted: 'border-muted-foreground/40'
  }
}

export const availableColors: ProjectColor[] = [
  'blue',
  'purple',
  'pink',
  'red',
  'orange',
  'yellow',
  'green',
  'cyan',
  'gray'
]

export function getColorClasses(color: ProjectColor) {
  return projectColors[color] || projectColors.blue
}
