/** Allows one HTML draft per run: the first accepted one takes the turn, a rejected one takes nothing. */
export class ArtifactDraftCollector {
  private taken = false;

  get hasDraft(): boolean {
    return this.taken;
  }

  /** Answers true for the first draft of the run and false for every later one. */
  claim(): boolean {
    if (this.taken) {
      return false;
    }
    this.taken = true;
    return true;
  }
}
