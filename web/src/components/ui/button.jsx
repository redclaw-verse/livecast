import { cva } from "class-variance-authority";
import { cn } from "../../lib/utils.js";

// Minimal shadcn-style button. Kept dependency-light (no Radix Slot) since the
// app only needs a plain button element.
const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-xl font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:pointer-events-none disabled:opacity-50 select-none",
  {
    variants: {
      variant: {
        default: "bg-white text-black hover:bg-neutral-200 focus-visible:ring-white",
        live: "bg-live text-white hover:bg-red-600 focus-visible:ring-live",
        outline:
          "border border-neutral-700 bg-transparent text-neutral-100 hover:bg-neutral-900 focus-visible:ring-neutral-500",
      },
      size: {
        default: "h-12 px-6 text-base",
        lg: "h-16 px-8 text-lg",
        xl: "h-24 px-10 text-2xl",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  }
);

export function Button({ className, variant, size, ...props }) {
  return <button className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
