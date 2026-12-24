import { CatsService } from "./cats.service";
export class CatsController {
  constructor(private readonly cats: CatsService) {}
  create(dto: any) {
    return this.cats.create(dto);
  }
}
