import { createFileRoute } from '@tanstack/react-router'
import ClippingStudio from '../features/dom-clipping/ClippingStudio'

export const Route = createFileRoute('/editor')({ component: ClippingStudio })
