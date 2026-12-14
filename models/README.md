# Local vision models

These files are bundled so object detection and scene recognition work offline.
No image is sent to a cloud provider.

| Path | Model | Source | License |
|---|---|---|---|
| `Xenova/yolos-tiny/` | YOLOS-tiny (COCO object detection, quantized ONNX) | https://huggingface.co/Xenova/yolos-tiny (base: https://huggingface.co/hustvl/yolos-tiny) | Apache-2.0 |
| `places365/places_fp16.onnx` | Places365-ResNet18 (scene/place classification, ONNX) | https://huggingface.co/mlboydaisuke/Places365-ResNet18-OpenVINO | MIT |
| `places365/categories_places365.txt` | Places365 class names | https://github.com/CSAILVision/places365 | Places365 dataset attribution |

The YOLOS ONNX file is `onnx/model_quantized.onnx` (about 9.7 MB). The Places365
file is fp16 ONNX (about 45.5 MB). Inference uses `@xenova/transformers` for
YOLOS and `onnxruntime-web` (WASM) for Places365; both run locally.

`browser_vision` combines object boxes, scene labels and Tesseract OCR. OCR
language data is in the npm packages `@tesseract.js-data/{eng,rus,hye}`.
