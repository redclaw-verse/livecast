import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";

// Standard shadcn-style class combiner.
export function cn(...inputs) {
  return twMerge(clsx(inputs));
}
