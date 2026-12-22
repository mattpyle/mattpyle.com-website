export interface TestTime {
  file: string;
  name?: string;
  seconds: number;
}
export declare function writeList(folder: string, name: 'selected' | 'ran', files: string[]): void;
export declare function readTimes(file: string): TestTime[];
export declare function wholeFiles(times: TestTime[]): TestTime[];
