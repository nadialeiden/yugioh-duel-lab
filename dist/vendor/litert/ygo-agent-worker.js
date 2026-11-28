const shapes = [[1,512], [1,512], [1,24,12], [1,160,41], [1,23], [1,32,14]];
let model, Tensor;
let recurrent = [new Float32Array(512), new Float32Array(512)];

self.onmessage = async ({data}) => {
  try {
    if (data.type === 'load') {
      const runtime = await import('./index.js');
      Tensor = runtime.Tensor;
      await runtime.loadLiteRt(new URL('./litert_wasm_compat_internal.js', self.location.href).href);
      model = await runtime.loadAndCompile(new URL('../../data/ygo-agent-v01.tflite', self.location.href), {accelerator:'wasm'});
      const inputs = model.getInputDetails();
      if (inputs.length !== shapes.length || inputs.some((input, i) => String(Array.from(input.shape)) !== String(shapes[i]))) {
        throw new Error('Unexpected YGO Agent checkpoint signature.');
      }
      return self.postMessage({ready:true});
    }
    const arrays = [...recurrent, data.actions, data.cards, data.global, data.history];
    const inputs = [];
    let outputs = [];
    try {
      arrays.forEach((array, i) => inputs.push(new Tensor(array, shapes[i])));
      outputs = Object.values(await model.run(inputs));
      const [hidden, cell, probabilities] = await Promise.all(outputs.slice(0, 3).map(tensor => tensor.data()));
      recurrent = [new Float32Array(hidden), new Float32Array(cell)];
      self.postMessage({probabilities:Array.from(probabilities)});
    } finally {
      for (const tensor of [...inputs, ...outputs]) tensor.delete();
    }
  } catch (error) {
    self.postMessage({error:error.message});
  }
};
