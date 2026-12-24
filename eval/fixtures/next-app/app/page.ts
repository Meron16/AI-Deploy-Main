import { posts } from "./data";
export function titles(): string[] {
  return posts.map((p) => p.title + p.author);
}
