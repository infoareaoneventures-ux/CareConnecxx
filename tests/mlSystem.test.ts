import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { CaregiverMatcherModel } from '../services/mlModel';
import { generateTrainingData, exportForTensorFlow } from '../services/trainingData';

// The sample data and TensorFlow.js (starting weights, dropout, shuffling) all draw from Math.random,
// so an unseeded run trains a different model every time and failed CI now and then.
function seedRandom(seed: number) {
  let a = seed;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    // mulberry32
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  });
}

describe('ML System Tests', () => {
  let model: CaregiverMatcherModel;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeAll(async () => {
    seedRandom(1);
    model = new CaregiverMatcherModel();
    await model.initialize();
  });

  it('should initialize the model', () => {
    expect(model.isReady()).toBe(true);
  });

  it('should generate 15,000 training samples', () => {
    const samples = generateTrainingData(100); // Use 100 for quick test
    expect(samples).toHaveLength(100);
    expect(samples[0].features).toHaveLength(50);
    expect(samples[0].label).toBeGreaterThanOrEqual(0);
    expect(samples[0].label).toBeLessThanOrEqual(100);
  });

  it('should make predictions', () => {
    const features = new Array(50).fill(0.5);
    const score = model.predict(features);
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(100);
  });

  it('should train on sample data', async () => {
    seedRandom(2);
    const samples = generateTrainingData(100);
    const { features, labels } = exportForTensorFlow(samples);
    
    const history = await model.train(features, labels, {
      epochs: 5,
      batchSize: 16,
      validationSplit: 0.2,
      shuffle: true
    });

    expect(history).toHaveLength(5);
    expect(history[0].loss).toBeDefined();
    expect(history[4].loss).toBeLessThan(history[0].loss); // Loss should decrease
  });

  it('should do online learning', async () => {
    // Two models with the same starting point get opposite feedback on the same matches.
    const averageScoreAfter = async (feedbackLabel: number) => {
      seedRandom(3);
      const learner = new CaregiverMatcherModel();
      await learner.initialize();
      const { features } = exportForTensorFlow(generateTrainingData(32));
      await learner.onlineLearning(features, features.map(() => feedbackLabel), 30);
      const scores = learner.predictBatch(features);
      learner.dispose();
      return scores.reduce((sum, score) => sum + score, 0) / scores.length;
    };

    const afterGoodFeedback = await averageScoreAfter(1);
    const afterBadFeedback = await averageScoreAfter(0);

    expect(afterGoodFeedback).toBeGreaterThan(afterBadFeedback + 5);
  }, 30_000);
});
