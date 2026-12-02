import express from 'express';
        
const app = express();
app.use(express.json({ limit: '5mb' }));
        
const PORT = 3000;
        
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'bastyon-signer-bridge',
    timestamp: new Date().toISOString()
  });
});
        
app.post('/test-publish', (req, res) => {
  console.log('Получен запрос от n8n:', req.body);
  res.json({
    success: true,
    message: 'Мост между n8n и Node.js работает корректно!',
    receivedData: req.body
  });
});
        
app.listen(PORT, '127.0.0.1', () => {
  console.log(`Bastyon Signer Bridge запущен на http://127.0.0.1:${PORT}`);
});
