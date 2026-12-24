import { CreateCatDto } from "./create-cat.dto";
export class CatsService {
  create(dto: CreateCatDto): string {
    return `${dto.name} (${dto.age})`;
  }
}
