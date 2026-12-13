require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const multer = require('multer'); // NOUVEAU : pour l'upload de PDF

const app = express();
const PORT = process.env.PORT || 3000;

// Client Supabase avec la clé service_role
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Configuration de multer (garde le fichier en mémoire temporairement)
const upload = multer({ storage: multer.memoryStorage() });

// Middleware
app.use(cors());
app.use(express.json());

// Middleware d'authentification admin
function requireAdmin(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token !== process.env.ADMIN_SECRET_TOKEN) {
    return res.status(401).json({ error: 'Accès non autorisé.' });
  }
  next();
}

// Vérification Admin OU Répétiteur (pour les routes partagées)
function requireStaff(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  const adminToken = process.env.ADMIN_SECRET_TOKEN;
  const repToken = process.env.REPETITEUR_SECRET_TOKEN;

  if (token !== adminToken && token !== repToken) {
    return res.status(401).json({ error: 'Accès non autorisé.' });
  }
  next();
}

// ============ ROUTES PUBLIQUES ============

// 1. Lister les tuteurs avec leurs matières
app.get('/api/tuteurs', async (req, res) => {
  const { data, error } = await supabase
    .from('tuteurs')
    .select(`id, nom_complet, niveau, tuteur_matieres ( matiere_id, matieres ( id, nom ) )`);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// 2. Lister les matières
app.get('/api/matieres', async (req, res) => {
  const { data, error } = await supabase.from('matieres').select('*');
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// 3. Voir les séances (sans le lien Meet pour la sécurité)
app.get('/api/seances', async (req, res) => {
  const { data, error } = await supabase
    .from('seances')
    .select(`
      id, titre, description, date_seance, heure_debut, heure_fin, statut, tuteur_id,
      matieres ( nom ),
      tuteurs ( nom_complet )
    `)
    .order('date_seance', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// 4. Rejoindre une séance (enregistre la présence et donne le lien Meet)
app.post('/api/seances/:id/rejoindre', async (req, res) => {
  const seanceId = req.params.id;
  const { prenom } = req.body;

  if (!prenom || prenom.trim() === '') {
    return res.status(400).json({ error: 'Le prénom est obligatoire.' });
  }

  const { data: seance, error: errSeance } = await supabase
    .from('seances')
    .select('lien_meet, statut')
    .eq('id', seanceId)
    .single();

  if (errSeance || !seance) return res.status(404).json({ error: 'Séance introuvable.' });
  if (seance.statut === 'annulee') return res.status(403).json({ error: 'Cette séance a été annulée.' });

  const { error: errPresence } = await supabase.from('presences').insert({
    seance_id: seanceId,
    etudiant_prenom: prenom.trim()
  });

  if (errPresence) return res.status(500).json({ error: errPresence.message });

  res.json({ lien_meet: seance.lien_meet });
});

// 5. Récupérer le lien du PDF de l'emploi du temps
app.get('/api/emploi-du-temps', async (req, res) => {
  const { data } = supabase.storage.from('emplois-du-temps').getPublicUrl('emploi_du_temps.pdf');
  res.json({ url: data.publicUrl });
});

// ============ ROUTES ADMIN (protégées) ============

// 6. Ajouter un tuteur
app.post('/api/admin/tuteurs', requireAdmin, async (req, res) => {
  const { nom_complet, niveau, matieres } = req.body;
  if (!nom_complet || !niveau || !matieres?.length) {
    return res.status(400).json({ error: 'Données incomplètes.' });
  }

  const { data: tuteur, error: errTuteur } = await supabase
    .from('tuteurs').insert({ nom_complet, niveau }).select().single();
  if (errTuteur) return res.status(500).json({ error: errTuteur.message });

  const liaisons = matieres.map(matiere_id => ({ tuteur_id: tuteur.id, matiere_id }));
  const { error: errLiaisons } = await supabase.from('tuteur_matieres').insert(liaisons);
  if (errLiaisons) return res.status(500).json({ error: errLiaisons.message });

  res.status(201).json(tuteur);
});

// 7. Supprimer un tuteur
app.delete('/api/admin/tuteurs/:id', requireAdmin, async (req, res) => {
  const { error } = await supabase.from('tuteurs').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ message: 'Tuteur supprimé.' });
});

// 8. Créer une séance
app.post('/api/admin/seances', requireAdmin, async (req, res) => {
  const { matiere_id, tuteur_id, titre, description, date_seance, heure_debut, heure_fin, lien_meet } = req.body;
  
  const { data, error } = await supabase.from('seances').insert({
    matiere_id, tuteur_id, titre, description, date_seance, heure_debut, heure_fin, lien_meet
  }).select().single();

  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

// 9. Statistiques de présence pour les courbes
app.get('/api/admin/stats-presences', requireStaff, async (req, res) => {
  const { data, error } = await supabase
    .from('seances')
    .select(`
      id, titre, date_seance, statut,
      matieres ( nom ),
      presences ( id, etudiant_prenom )
    `)
    .order('date_seance', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// 10. Uploader l'emploi du temps PDF
app.post('/api/admin/emploi-du-temps', requireAdmin, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu.' });
    
    const { error } = await supabase.storage
      .from('emplois-du-temps')
      .upload('emploi_du_temps.pdf', req.file.buffer, {
        contentType: 'application/pdf',
        upsert: true
      });

    if (error) throw error;
    res.json({ message: 'Emploi du temps mis à jour !' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// Modifier un répétiteur (Admin)
app.put('/api/admin/tuteurs/:id', requireAdmin, async (req, res) => {
  const { nom_complet, niveau, matieres } = req.body;
  const tuteurId = req.params.id;

  if (!nom_complet || !niveau || !matieres?.length) {
    return res.status(400).json({ error: 'Données incomplètes.' });
  }

  // 1. Mettre à jour les infos de base
  const { error: errTuteur } = await supabase
    .from('tuteurs')
    .update({ nom_complet, niveau })
    .eq('id', tuteurId);

  if (errTuteur) return res.status(500).json({ error: errTuteur.message });

  // 2. Mettre à jour les matières (on supprime les anciennes, on ajoute les nouvelles)
  await supabase.from('tuteur_matieres').delete().eq('tuteur_id', tuteurId);
  
  const liaisons = matieres.map(matiere_id => ({ tuteur_id: tuteurId, matiere_id }));
  const { error: errLiaisons } = await supabase.from('tuteur_matieres').insert(liaisons);
  
  if (errLiaisons) return res.status(500).json({ error: errLiaisons.message });

  res.json({ message: 'Répétiteur modifié avec succès.' });
});


// Modifier une séance (Admin)
app.put('/api/admin/seances/:id', requireAdmin, async (req, res) => {
  const { matiere_id, tuteur_id, titre, description, date_seance, heure_debut, heure_fin, lien_meet } = req.body;
  
  const { error } = await supabase
    .from('seances')
    .update({ matiere_id, tuteur_id, titre, description, date_seance, heure_debut, heure_fin, lien_meet })
    .eq('id', req.params.id);

  if (error) return res.status(500).json({ error: error.message });
  res.json({ message: 'Séance modifiée avec succès.' });
});


// Route pour l'admin : récupérer toutes les séances AVEC le lien Meet
app.get('/api/admin/seances', requireAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('seances')
    .select(`id, titre, description, date_seance, heure_debut, heure_fin, statut, lien_meet, matiere_id, tuteur_id, matieres ( nom ), tuteurs ( nom_complet )`)
    .order('date_seance', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// 11. Créer un bilan (Admin ET Répétiteur)
app.post('/api/admin/bilans', requireStaff, async (req, res) => {
  const { seance_id, tuteur_id, notions_vues, difficultes, recommandations } = req.body;
  
  const { data, error } = await supabase.from('bilans').insert({
    seance_id, tuteur_id, notions_vues, difficultes, recommandations
  }).select().single();

  if (error) {
    // Gérer l'erreur si un bilan existe déjà pour cette séance
    if (error.code === '23505') return res.status(409).json({ error: 'Un bilan existe déjà pour cette séance.' });
    return res.status(500).json({ error: error.message });
  }
  res.status(201).json(data);
});

// 12. Lire les bilans (Admin ET Répétiteur)
app.get('/api/admin/bilans', requireStaff, async (req, res) => {
  const { data, error } = await supabase
    .from('bilans')
    .select(`
      id, notions_vues, difficultes, recommandations, date_creation,
      seances ( titre, date_seance, matieres ( nom ) ),
      tuteurs ( nom_complet )
    `)
    .order('date_creation', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// 13. Statistiques globales pour les cartes du Dashboard
app.get('/api/admin/stats-globales', requireStaff, async (req, res) => {
  try {
    // On lance toutes les requêtes en parallèle pour que ce soit rapide
    const [seancesRes, tuteursRes, presencesRes] = await Promise.all([
      supabase.from('seances').select('*', { count: 'exact', head: true }),
      supabase.from('tuteurs').select('*', { count: 'exact', head: true }),
      supabase.from('presences').select('etudiant_prenom')
    ]);

    if (seancesRes.error || tuteursRes.error || presencesRes.error) {
      throw new Error('Erreur lors de la récupération des statistiques.');
    }

    // Calcul du nombre d'étudiants uniques (basé sur les prénoms saisis)
    const presencesData = presencesRes.data || [];
    const etudiantsUniques = new Set(presencesData.map(p => p.etudiant_prenom.toLowerCase().trim())).size;

    res.json({
      total_seances: seancesRes.count || 0,
      total_tuteurs: tuteursRes.count || 0,
      total_presences: presencesData.length,
      total_etudiants_uniques: etudiantsUniques
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============ ROUTES MANQUANTES AJOUTÉES ============

// Supprimer une séance
app.delete('/api/admin/seances/:id', requireAdmin, async (req, res) => {
  const { error } = await supabase.from('seances').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ message: 'Séance supprimée.' });
});

// Lister les documents (Public)
app.get('/api/documents', async (req, res) => {
  const { data, error } = await supabase
    .from('documents')
    .select(`*, matieres ( nom )`)
    .order('date_upload', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Uploader un document (Admin/Répétiteur)
app.post('/api/admin/documents', requireStaff, upload.single('fichier'), async (req, res) => {
  try {
    const { titre, type_doc, matiere_id, uploadeur_nom } = req.body;
    if (!req.file) return res.status(400).json({ error: 'Fichier manquant.' });

    const fileName = `doc_${Date.now()}.pdf`;
    
    // Upload sur Supabase Storage
    const { error: uploadError } = await supabase.storage
      .from('emplois-du-temps')
      .upload(fileName, req.file.buffer, { contentType: 'application/pdf' });
    if (uploadError) throw uploadError;

    const { data: urlData } = supabase.storage.from('emplois-du-temps').getPublicUrl(fileName);

    // Insertion dans la base
    const { error: dbError } = await supabase.from('documents').insert({
      titre, type_doc, matiere_id, fichier_url: urlData.publicUrl, uploadeur_nom
    });
    if (dbError) throw dbError;

    res.json({ message: 'Document ajouté avec succès !' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// Supprimer toutes les présences (Réinitialiser le graphique)
app.delete('/api/admin/presences/reset', requireStaff, async (req, res) => {
  try {
    // Supabase exige une condition (neq) pour autoriser une suppression globale
    const { error } = await supabase.from('presences').delete().neq('id', 0); 
    if (error) throw error;
    res.json({ message: 'Graphique réinitialisé avec succès.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Supprimer un document (Admin/Répétiteur)
app.delete('/api/admin/documents/:id', requireStaff, async (req, res) => {
  try {
    const docId = req.params.id;

    // 1. On récupère l'URL du fichier pour connaître son nom
    const { data: doc, error: errGet } = await supabase
      .from('documents')
      .select('fichier_url')
      .eq('id', docId)
      .single();

    if (errGet || !doc) return res.status(404).json({ error: 'Document introuvable.' });

    // 2. On extrait le nom du fichier depuis l'URL
    const fileName = doc.fichier_url.split('/').pop();

    // 3. On supprime le fichier physique dans Supabase Storage
    const { error: errStorage } = await supabase.storage
      .from('emplois-du-temps')
      .remove([fileName]);
    
    if (errStorage) throw errStorage;

    // 4. On supprime la ligne dans la base de données
    const { error: errDb } = await supabase
      .from('documents')
      .delete()
      .eq('id', docId);
    
    if (errDb) throw errDb;

    res.json({ message: 'Document supprimé avec succès.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Démarrer le serveur
app.listen(PORT, () => {
  console.log(`✅ Backend démarré sur le port ${PORT}`);
});
